import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bumpEdgeCacheVersion,
  resetEdgeCacheInFlightForTest,
  withEdgeCache,
} from '../../worker/infra/edge-cache';

function installMockEdgeCache() {
  const store = new Map<string, Response>();
  let putCalls = 0;
  const mockCache = {
    async match(req: Request | string) {
      const key = typeof req === 'string' ? req : req.url;
      const hit = store.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(req: Request | string, res: Response) {
      putCalls += 1;
      const key = typeof req === 'string' ? req : req.url;
      store.set(key, res.clone());
    },
    async delete(req: Request | string) {
      const key = typeof req === 'string' ? req : req.url;
      return store.delete(key);
    },
  };
  const prevCaches = globalThis.caches;
  Object.defineProperty(globalThis, 'caches', {
    value: { default: mockCache },
    configurable: true,
    writable: true,
  });
  return {
    getPutCalls: () => putCalls,
    restore: () => {
      Object.defineProperty(globalThis, 'caches', {
        value: prevCaches,
        configurable: true,
        writable: true,
      });
    },
  };
}

describe('Wave 66: mail_outbox/group_buy_members 排序复合索引与边缘缓存失效陈旧头防护', () => {
  let restoreCaches: (() => void) | null = null;

  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    restoreCaches?.();
    restoreCaches = null;
  });

  it('1. mail_outbox 轮询/重投及 group_buy_members 列表查询全部命中排序复合索引（0 SCAN / 0 TEMP B-TREE）', () => {
    const db = new DatabaseSync(':memory:');
    try {
      const sql = readFileSync(resolve(process.cwd(), 'migrations/0000_accthub_baseline.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const trimmed = stmt.trim();
        if (trimmed) db.exec(trimmed);
      }

      const explain = (q: string) =>
        (db.prepare(`EXPLAIN QUERY PLAN ${q}`).all() as Array<{ detail: string }>)
          .map((r) => r.detail)
          .join(' | ');

      const cases: Array<[string, string, string]> = [
        [
          'mail_outbox_drain',
          "SELECT * FROM mail_outbox WHERE status = 'pending' AND next_attempt_at <= 1700000000 AND lease_until <= 1700000000 ORDER BY next_attempt_at ASC, id ASC LIMIT 20",
          'idx_mail_outbox_due_order',
        ],
        [
          'mail_outbox_requeue',
          "SELECT id FROM mail_outbox WHERE order_id = 42 AND owner_agent_id = 0 AND scene IN ('order_delivery', 'order_resend') AND status = 'pending' ORDER BY id ASC LIMIT 1",
          'idx_mail_outbox_order_owner_status_id',
        ],
        [
          'group_buy_members_list',
          'SELECT * FROM group_buy_members WHERE session_id = 9 ORDER BY id ASC',
          'idx_group_buy_members_session_id',
        ],
      ];

      for (const [label, query, expectedIndex] of cases) {
        const plan = explain(query);
        expect(plan, `${label} should use ${expectedIndex}`).toContain(expectedIndex);
        expect(plan, `${label} must not full-table SCAN`).not.toMatch(/\bSCAN\b/);
        expect(plan, `${label} must not USE TEMP B-TREE`).not.toContain('TEMP B-TREE');
      }
    } finally {
      db.close();
    }
  });

  it('2. 计算在途遭遇同租户缓存失效时，响应头强制降级为 Cache-Control: no-store 与 STALE-BYPASS', async () => {
    const cache = installMockEdgeCache();
    restoreCaches = cache.restore;
    let round = 0;
    const compute = vi.fn(async () => {
      round += 1;
      if (round === 1) {
        bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: 66 });
      }
      return { round };
    });

    const app = new Hono();
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(c, 15, compute, { namespace: 'catalog', tenantScope: 't_66' })
    );

    const res1 = await app.fetch(new Request('https://w66.example.com/api/storefront/products'));
    expect(res1.status).toBe(200);
    expect(await res1.json()).toEqual({ round: 1 });
    expect(res1.headers.get('Cache-Control')).toBe('no-store');
    expect(res1.headers.get('X-Edge-Cache')).toBe('STALE-BYPASS');
    expect(cache.getPutCalls()).toBe(0);

    const res2 = await app.fetch(new Request('https://w66.example.com/api/storefront/products'));
    expect(res2.status).toBe(200);
    expect(await res2.json()).toEqual({ round: 2 });
    expect(res2.headers.get('Cache-Control')).toContain('s-maxage=15');
    expect(res2.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(cache.getPutCalls()).toBe(1);
  });

  it('3. 计算在途失效且客户端携带命中旧 ETag 的 If-None-Match 时，拒绝返回 304 防止上游代理续命陈旧快照', async () => {
    const cache = installMockEdgeCache();
    restoreCaches = cache.restore;

    const app = new Hono();
    let bumpOnCompute = false;
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(
        c,
        15,
        async () => {
          if (bumpOnCompute) {
            bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: 67 });
          }
          return { sku: 'same-body' };
        },
        { namespace: 'catalog', tenantScope: 't_67' }
      )
    );

    // 先取得稳定 ETag，再主动推进世代使后续请求进入计算分支
    const seedRes = await app.fetch(new Request('https://w67.example.com/api/storefront/products'));
    const etag = seedRes.headers.get('ETag');
    expect(etag).toBeTruthy();

    bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: 67 });
    bumpOnCompute = true;

    const conditionalRes = await app.fetch(
      new Request('https://w67.example.com/api/storefront/products', {
        headers: { 'If-None-Match': etag ?? '' },
      })
    );
    expect(conditionalRes.status).toBe(200);
    expect(conditionalRes.headers.get('Cache-Control')).toBe('no-store');
    expect(conditionalRes.headers.get('X-Edge-Cache')).toBe('STALE-BYPASS');
    expect(await conditionalRes.json()).toEqual({ sku: 'same-body' });
  });
});
