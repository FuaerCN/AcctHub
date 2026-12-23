import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { upstreamItems } from '../../worker/db/schema/index';
import { resetEdgeCacheInFlightForTest, withEdgeCache } from '../../worker/infra/edge-cache';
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

describe('Wave 99：分站分类/代理等级/退款轮询部分覆盖索引消除 TEMP B-TREE + 边缘缓存流释放与新建货源零误失效', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('[W99-1] 4 条高频查询命中复合/部分覆盖索引，彻底消除 USE TEMP B-TREE 与全表 SCAN', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      db.exec(readFileSync(baselineSqlPath, 'utf8'));

      const cases: Array<[string, string, string, boolean]> = [
        [
          'agent_categories_list',
          'SELECT * FROM categories WHERE owner_agent_id IN (42, 0) ORDER BY owner_agent_id DESC, sort_order ASC, id ASC',
          'idx_categories_owner_sort',
          false,
        ],
        [
          'agent_tiers_owner_rank',
          'SELECT * FROM agent_tiers WHERE owner_agent_id = 0 ORDER BY level_rank ASC, min_recharge ASC',
          'idx_agent_tiers_owner_rank_recharge',
          false,
        ],
        [
          'agent_tiers_owner_discount',
          'SELECT * FROM agent_tiers WHERE owner_agent_id = 0 ORDER BY discount_rate ASC, level_rank DESC',
          'idx_agent_tiers_owner_discount_rank',
          false,
        ],
        [
          'refund_poll_batch',
          "SELECT order_no FROM order_refunds WHERE mode = 'automatic' AND route = 'original_payment' AND provider = 'stripe' AND status IN ('submitting', 'pending', 'unknown') AND updated_at <= datetime('now', '-60 seconds') ORDER BY updated_at ASC, order_no ASC LIMIT 20",
          'COVERING INDEX idx_order_refunds_poll_due',
          true,
        ],
      ];

      for (const [name, sqlText, expectedIdx, requireCovering] of cases) {
        const plan = explain(db, sqlText);
        expect(plan, `[${name}] plan=${plan}`).toContain(expectedIdx);
        if (requireCovering) {
          expect(plan, `[${name}] require covering`).toContain('COVERING INDEX');
        }
        expect(plan, `[${name}] no SCAN`).not.toMatch(/\bSCAN\b/);
        expect(plan, `[${name}] no TEMP B-TREE`).not.toContain('TEMP B-TREE');
      }
    } finally {
      db.close();
    }
  });

  it('[W99-2] withEdgeCache 命中 304 Not Modified 与 HEAD 请求时主动取消未消费的缓存流句柄', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const makeCachedResponse = () => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"ok":true}'));
          controller.close();
        },
        cancel: cancelSpy,
      });
      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          ETag: 'W/"test-etag-1"',
        },
      });
    };

    const mockDefaultCache = {
      match: vi.fn(async () => makeCachedResponse()),
      put: vi.fn(async () => undefined),
      delete: vi.fn(async () => true),
    };
    vi.stubGlobal('caches', { default: mockDefaultCache });

    const app = new Hono();
    app.on(['GET', 'HEAD'], '/api/storefront/ping', (c) =>
      withEdgeCache(c, 15, async () => ({ ok: true }), {
        namespace: 'bootstrap',
        tenantScope: 't_0',
      })
    );

    const res304 = await app.request('https://shop.example.com/api/storefront/ping', {
      method: 'GET',
      headers: { Host: 'shop.example.com', 'If-None-Match': 'W/"test-etag-1"' },
    });
    expect(res304.status).toBe(304);
    expect(res304.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(cancelSpy).toHaveBeenCalledTimes(1);

    const resHead = await app.request('https://shop.example.com/api/storefront/ping', {
      method: 'HEAD',
      headers: { Host: 'shop.example.com' },
    });
    expect(resHead.status).toBe(200);
    expect(resHead.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(await resHead.text()).toBe('');
    expect(cancelSpy).toHaveBeenCalledTimes(2);
  });

  it('[W99-3] PUT /api/admin/upstreams/items/:itemId 仅编辑待采暂存元数据或 reset_pending 时零误失效商城 catalog 缓存，ignore 动作仍正常失效', async () => {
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
          name: 'Wave99 上游源',
          protocol: 'yiciyuan',
          base_url: 'https://upstream-w99.example.com',
          auth_id: 'merchant_w99',
          auth_secret: 'secret_w99_123456',
          is_enabled: true,
        }),
      });
      expect(createRes.status).toBe(200);
      const createdBody = (await createRes.json()) as { id?: number };
      const sourceId = Number(createdBody.id);
      expect(sourceId).toBeGreaterThan(0);

      const [stagedItem] = await ctx.db
        .insert(upstreamItems)
        .values({
          sourceId,
          upstreamItemId: 'REMOTE-W99-1',
          rawTitle: 'Wave99 暂存商品',
          rawPrice: 12.5,
          rawStock: 10,
          collectStatus: 'pending',
        })
        .returning();

      const r1 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r1.status).toBe(200);
      expect(r1.headers.get('X-Edge-Cache')).toBe('MISS');

      const r2 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r2.status).toBe(200);
      expect(r2.headers.get('X-Edge-Cache')).toBe('HIT');

      // 仅修改待采暂存字段与 reset_pending 不应击穿商城 catalog 边缘缓存
      const metaRes = await ctx.request(
        `https://shop.example.com/api/admin/upstreams/items/${stagedItem.id}`,
        {
          method: 'PUT',
          headers: {
            ...adminAuth,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ lock_local_price: true, action: 'reset_pending' }),
        }
      );
      expect(metaRes.status).toBe(200);
      expect(metaRes.headers.get('X-Edge-Cache-Skip-Invalidation')).toBeNull();

      const r3 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r3.status).toBe(200);
      expect(r3.headers.get('X-Edge-Cache')).toBe('HIT');

      // ignore 动作可能下架关联本地商品，必须正常失效 catalog 边缘缓存
      const ignoreRes = await ctx.request(
        `https://shop.example.com/api/admin/upstreams/items/${stagedItem.id}`,
        {
          method: 'PUT',
          headers: {
            ...adminAuth,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ action: 'ignore' }),
        }
      );
      expect(ignoreRes.status).toBe(200);

      const r4 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(r4.status).toBe(200);
      expect(r4.headers.get('X-Edge-Cache')).toBe('MISS');
    } finally {
      ctx.close();
    }
  });
});
