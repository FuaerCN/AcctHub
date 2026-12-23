import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resetEdgeCacheInFlightForTest } from '../../worker/infra/edge-cache';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp } from './helpers/test-app';

const baselineSqlPath = resolve(process.cwd(), 'migrations/0000_accthub_baseline.sql');

function explain(db: DatabaseSync, sqlText: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all() as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' | ');
}

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
    delete: vi.fn(async (req: Request) => store.delete(req.url)),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 107：风控/财务/总控 5 条高频查询覆盖索引升级 + 上游零变更同步零误失效边缘缓存', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('[W107-1] 5 条高频查询全部命中覆盖/排序索引，彻底消除 TEMP B-TREE 与风控/财务回表', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      db.exec(readFileSync(baselineSqlPath, 'utf8'));

      const cases: Array<[string, string, string, boolean]> = [
        [
          'overview_category_groups',
          'SELECT * FROM category_groups ORDER BY sort_order ASC, id ASC LIMIT 200',
          'idx_category_groups_sort_id',
          false,
        ],
        [
          'risk_delivered_cards_5m',
          "SELECT COALESCE(SUM(quantity), 0) FROM orders WHERE status IN ('paid','delivered','upstream_pending','fulfillment_failed') AND created_at >= datetime('now', '-5 minutes')",
          'COVERING INDEX idx_orders_status_created',
          true,
        ],
        [
          'risk_pending_by_ip',
          "SELECT count(*) FROM orders WHERE status = 'pending_payment' AND buyer_ip = '1.2.3.4' AND created_at >= datetime('now', '-10 minutes')",
          'COVERING INDEX idx_orders_pending_ip_time',
          true,
        ],
        [
          'risk_pending_by_email_domain',
          "SELECT contact_email FROM orders WHERE status = 'pending_payment' AND created_at >= datetime('now', '-10 minutes') AND lower(contact_email) LIKE '%@gmail.com' LIMIT 200",
          'COVERING INDEX idx_orders_pending_time_email',
          true,
        ],
        [
          'cashflows_cdk_redeemed',
          "SELECT COALESCE(ROUND(SUM(amount), 2), 0) FROM recharge_cdks WHERE status = 'used' AND used_at >= '2026-12-01'",
          'COVERING INDEX idx_cdks_status',
          true,
        ],
      ];

      for (const [name, sqlText, expectedIdx, requireCovering] of cases) {
        const plan = explain(db, sqlText);
        expect(plan, `[${name}] plan=${plan}`).toContain(expectedIdx);
        expect(plan, `[${name}] should not use TEMP B-TREE: ${plan}`).not.toContain('TEMP B-TREE');
        if (requireCovering) {
          expect(plan, `[${name}] require covering index: ${plan}`).toContain('COVERING INDEX');
        }
      }
    } finally {
      db.close();
    }
  });

  it('[W107-2] POST /api/admin/upstreams/:id/sync 零变更同步零误失效商城 catalog 边缘缓存，删除货源仍正常失效', async () => {
    installMemoryEdgeCache();
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const adminAuth = await ctx.adminHeaders();

      const createRes = await ctx.request('https://shop.example.com/api/admin/upstreams', {
        method: 'POST',
        headers: {
          ...adminAuth,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          name: 'Wave107 上游源',
          protocol: 'generic_json',
          base_url: 'https://upstream-w107.example.com',
          auth_id: 'merchant_w107',
          auth_secret: 'secret_w107_123456',
          is_enabled: true,
        }),
      });
      expect(createRes.status).toBe(200);
      const createdBody = (await createRes.json()) as { id?: number };
      const sourceId = Number(createdBody.id);
      expect(sourceId).toBeGreaterThan(0);

      const r1 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r1.status).toBe(200);
      expect(r1.headers.get('X-Edge-Cache')).toBe('MISS');

      const r2 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r2.status).toBe(200);
      expect(r2.headers.get('X-Edge-Cache')).toBe('HIT');

      // 2. 空同步（synced_count === 0 && out_of_stock_count === 0）不应击穿商城 catalog 边缘缓存
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => new Response(JSON.stringify({ code: 0, data: [], balance: 100 }), { status: 200 }))
      );
      const syncRes = await ctx.request(`https://shop.example.com/api/admin/upstreams/${sourceId}/sync`, {
        method: 'POST',
        headers: adminAuth,
      });
      expect(syncRes.status).toBe(200);
      expect(syncRes.headers.get('X-Edge-Cache-Skip-Invalidation')).toBeNull();
      const syncBody = (await syncRes.json()) as { synced_count?: number; out_of_stock_count?: number };
      expect(syncBody.synced_count).toBe(0);
      expect(syncBody.out_of_stock_count).toBe(0);

      const r4 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r4.status).toBe(200);
      expect(r4.headers.get('X-Edge-Cache')).toBe('HIT');

      // 3. 删除货源可能影响关联在售商品，仍必须正常失效 catalog 边缘缓存
      const delRes = await ctx.request(`https://shop.example.com/api/admin/upstreams/${sourceId}`, {
        method: 'DELETE',
        headers: adminAuth,
      });
      expect(delRes.status).toBe(200);

      const r5 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r5.status).toBe(200);
      expect(r5.headers.get('X-Edge-Cache')).toBe('MISS');
    } finally {
      ctx.close();
    }
  });
});
