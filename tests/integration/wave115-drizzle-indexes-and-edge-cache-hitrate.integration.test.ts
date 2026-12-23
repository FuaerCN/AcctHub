import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  resetEdgeCacheInFlightForTest,
  resolveEdgeCacheInvalidationForPath,
} from '../../worker/infra/edge-cache';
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

describe('Wave 115：上游/认证 4 条高频查询索引升级（零 TEMP B-TREE / 覆盖索引）+ 边缘缓存零误失效加固', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('[W115-1] 4 条高频生产查询全部精准命中新索引，消除 GROUP BY/ORDER BY 临时 B-Tree 与回表', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      db.exec(readFileSync(baselineSqlPath, 'utf8'));

      const cases: Array<[string, string, string, boolean]> = [
        [
          'bindings_enabled_by_source',
          'SELECT product_upstream_bindings.source_id, count(*) FROM product_upstream_bindings INNER JOIN products ON products.id = product_upstream_bindings.product_id WHERE product_upstream_bindings.is_enabled = 1 GROUP BY product_upstream_bindings.source_id',
          'COVERING INDEX idx_bindings_enabled_source_prod',
          true,
        ],
        [
          'up_orders_fallback_source_local',
          "SELECT * FROM upstream_orders WHERE source_id = 1 AND local_order_no = 'ORD-1' ORDER BY (CASE WHEN (status = 'pending' OR status = 'timeout_unknown') AND upstream_order_no = '' THEN 0 WHEN status = 'pending' OR status = 'timeout_unknown' THEN 1 ELSE 2 END), id DESC LIMIT 1",
          'idx_up_orders_source_local_prio',
          false,
        ],
        [
          'pwd_reset_recent_60s',
          "SELECT id FROM password_reset_codes WHERE site_agent_id = 0 AND email = 'a@b.com' AND created_at >= datetime('now', '-60 seconds') LIMIT 1",
          'COVERING INDEX idx_pwd_reset_site_email_created',
          true,
        ],
        [
          'pwd_reset_latest_valid',
          "SELECT * FROM password_reset_codes WHERE site_agent_id = 0 AND email = 'a@b.com' AND used_at IS NULL AND expires_at > datetime('now') ORDER BY id DESC LIMIT 1",
          'idx_pwd_reset_site_email_unused_id',
          false,
        ],
      ];

      for (const [name, sqlText, expectedIdx, requireCovering] of cases) {
        const plan = explain(db, sqlText);
        expect(plan, `[${name}] plan=${plan}`).toContain(expectedIdx);
        expect(plan, `[${name}] should not SCAN: ${plan}`).not.toContain('SCAN ');
        expect(plan, `[${name}] should not use TEMP B-TREE: ${plan}`).not.toContain('TEMP B-TREE');
        if (requireCovering) {
          expect(plan, `[${name}] require covering index: ${plan}`).toContain('COVERING INDEX');
        }
      }
    } finally {
      db.close();
    }
  });

  it('[W115-2] 上游异常单人工补发/余额退款与跳过/熔断态 FX 同步不误失效商城边缘缓存', async () => {
    expect(
      resolveEdgeCacheInvalidationForPath('/api/admin/upstreams/local-orders/ORD-W115/manual-fulfill', 0)
    ).toBeNull();
    expect(
      resolveEdgeCacheInvalidationForPath('/api/admin/upstreams/local-orders/ORD-W115/refund-balance', 0)
    ).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/upstreams/bindings', 0)).toEqual({
      scope: 'catalog',
    });

    installMemoryEdgeCache();
    const originalFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('upstream unavailable', { status: 503 }))
    );
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const adminAuth = await ctx.adminHeaders();

      const b1 = await ctx.request('https://shop.example.com/api/storefront/bootstrap');
      expect(b1.status).toBe(200);
      expect(b1.headers.get('X-Edge-Cache')).toBe('MISS');

      const b2 = await ctx.request('https://shop.example.com/api/storefront/bootstrap');
      expect(b2.status).toBe(200);
      expect(b2.headers.get('X-Edge-Cache')).toBe('HIT');

      // 外汇同步源全部失败时（ok: false），应跳过全局 bootstrap 边缘缓存失效
      const fxRes = await ctx.request('https://shop.example.com/api/admin/payment-plugins/sync-fx', {
        method: 'POST',
        headers: adminAuth,
      });
      expect(fxRes.status).toBe(200);
      const fxBody = (await fxRes.json()) as { ok?: boolean };
      expect(fxBody.ok).toBe(false);

      const b3 = await ctx.request('https://shop.example.com/api/storefront/bootstrap');
      expect(b3.status).toBe(200);
      expect(b3.headers.get('X-Edge-Cache')).toBe('HIT');
    } finally {
      vi.stubGlobal('fetch', originalFetch);
      ctx.close();
    }
  });
});
