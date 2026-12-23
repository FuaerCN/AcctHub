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

function installMockEdgeCache(opts?: { putDelayMs?: number }) {
  const store = new Map<string, Response>();
  let putCalls = 0;
  let matchCalls = 0;
  const putPromises: Promise<void>[] = [];
  const mockCache = {
    async match(req: Request | string) {
      matchCalls += 1;
      const key = typeof req === 'string' ? req : req.url;
      const hit = store.get(key);
      return hit ? hit.clone() : undefined;
    },
    async put(req: Request | string, res: Response) {
      putCalls += 1;
      const key = typeof req === 'string' ? req : req.url;
      const cloned = res.clone();
      const task = (async () => {
        if (opts?.putDelayMs) {
          await new Promise((r) => setTimeout(r, opts.putDelayMs));
        }
        store.set(key, cloned);
      })();
      putPromises.push(task);
      await task;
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
    getMatchCalls: () => matchCalls,
    flushPuts: () => Promise.all(putPromises),
    restore: () => {
      Object.defineProperty(globalThis, 'caches', {
        value: prevCaches,
        configurable: true,
        writable: true,
      });
    },
  };
}

describe('Wave 58: Drizzle 财务/审计热查询覆盖索引与边缘缓存写回单飞及陈旧写防护', () => {
  let restoreCaches: (() => void) | null = null;

  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    restoreCaches?.();
    restoreCaches = null;
  });

  it('1. 6 条财务对账与审计日志核心热查询全部命中覆盖索引或精确复合索引（0 SCAN / 0 TEMP B-TREE）', () => {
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
          'audit_logs_default_30d',
          "SELECT * FROM admin_audit_logs WHERE created_at >= datetime('now', '-30 days') ORDER BY created_at DESC, id DESC LIMIT 80",
          'idx_admin_audit_created_id',
        ],
        [
          'finance_recharge_summary',
          "SELECT COUNT(*), COALESCE(ROUND(SUM(amount), 2), 0) FROM recharge_records WHERE created_at >= '2026-11-01'",
          'COVERING INDEX idx_recharge_created_amount',
        ],
        [
          'finance_comm_upgrade_share',
          "SELECT COALESCE(ROUND(SUM(amount), 2), 0) FROM commission_ledger WHERE reward_type = 'tier_upgrade_fee' AND created_at >= '2026-11-01'",
          'COVERING INDEX idx_commission_reward_created_amount',
        ],
        [
          'finance_orders_sunk_cost',
          "SELECT COALESCE(ROUND(SUM(upstream_cost_total), 2), 0) FROM orders WHERE product_owner_agent_id = 0 AND created_at >= '2026-11-01' AND status = 'refunded'",
          'idx_orders_owner_created_status',
        ],
        [
          'finance_cdks_redeemed',
          "SELECT COALESCE(ROUND(SUM(amount), 2), 0) FROM recharge_cdks WHERE status = 'used' AND used_at >= '2026-11-01'",
          'idx_cdks_status (status=? AND used_at>?)',
        ],
        [
          'finance_pi_cash_inflow',
          "SELECT biz_type, COALESCE(ROUND(SUM(amount_cny), 2), 0) FROM payment_intents WHERE status = 'paid' AND payment_owner_agent_id = 0 AND substr(COALESCE(paid_at, created_at), 1, 10) >= '2026-11-01' GROUP BY biz_type",
          'COVERING INDEX idx_payment_intents_status_owner_biz_amt',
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

  it('2. Singleflight 在异步 edgeCache.put 写回窗口内持续合并并发请求，杜绝写回空窗期重复击穿 D1', async () => {
    const cache = installMockEdgeCache({ putDelayMs: 45 });
    restoreCaches = cache.restore;
    const compute = vi.fn(async () => ({ items: [1, 2, 3] }));
    const pendingWaitUntil: Promise<unknown>[] = [];

    const app = new Hono();
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(c, 10, compute, { namespace: 'catalog', tenantScope: 't_58' })
    );

    const execCtx = {
      waitUntil: (p: Promise<unknown>) => {
        pendingWaitUntil.push(p);
      },
      passThroughOnException: () => undefined,
    };

    const res1 = await app.fetch(
      new Request('https://w58.example.com/api/storefront/products'),
      {},
      execCtx as never
    );
    expect(res1.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(compute).toHaveBeenCalledTimes(1);

    // edgeCache.put 尚在 45ms 异步写回窗口内：第二请求应直接 COALESCED，不会二次计算
    const res2 = await app.fetch(
      new Request('https://w58.example.com/api/storefront/products'),
      {},
      execCtx as never
    );
    expect(res2.headers.get('X-Edge-Cache')).toBe('COALESCED');
    expect(compute).toHaveBeenCalledTimes(1);

    await Promise.all(pendingWaitUntil);
    await cache.flushPuts();

    // 写回完成后第三请求直接边缘 HIT
    const res3 = await app.fetch(
      new Request('https://w58.example.com/api/storefront/products'),
      {},
      execCtx as never
    );
    expect(res3.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(compute).toHaveBeenCalledTimes(1);
    expect(cache.getPutCalls()).toBe(1);
  });

  it('3. 计算在途遭遇同租户缓存失效时跳过陈旧 edgeCache.put，避免浪费写配额与污染旧世代键', async () => {
    const cache = installMockEdgeCache();
    restoreCaches = cache.restore;
    let round = 0;
    const compute = vi.fn(async () => {
      round += 1;
      if (round === 1) {
        // 计算在途发生同租户商品写操作，推进该租户 catalog 世代号
        bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: 59 });
      }
      return { round };
    });

    const app = new Hono();
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(c, 10, compute, { namespace: 'catalog', tenantScope: 't_59' })
    );

    const res1 = await app.fetch(new Request('https://w59.example.com/api/storefront/products'));
    expect(await res1.json()).toEqual({ round: 1 });
    // 世代已在计算在途过期，跳过陈旧写回
    expect(cache.getPutCalls()).toBe(0);

    // 新世代请求重新计算并正常写入边缘缓存
    const res2 = await app.fetch(new Request('https://w59.example.com/api/storefront/products'));
    expect(await res2.json()).toEqual({ round: 2 });
    expect(cache.getPutCalls()).toBe(1);
  });
});
