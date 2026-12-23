import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bumpEdgeCacheVersion,
  resetEdgeCacheInFlightForTest,
  resolveEdgeCacheInvalidationForPath,
  withEdgeCache,
} from '../../worker/infra/security';

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    }),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 19：Drizzle 新增复合索引覆盖、边缘缓存 Singleflight 合并与路径级精准失效集成验证', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    vi.unstubAllGlobals();
  });

  it('1. 新增 11 条高频运营/Cron/安全/分润热查询全部命中复合索引，零全表 SCAN 且零 TEMP B-TREE', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      const sql = readFileSync(join(process.cwd(), 'migrations', '0000_accthub_baseline.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) db.exec(s);
      }

      const cases: Array<{ name: string; sql: string; expectedIndex: string }> = [
        {
          name: 'orders:by_payment_intent_no',
          sql: 'SELECT * FROM orders WHERE payment_intent_no = ? LIMIT 1',
          expectedIndex: 'idx_orders_payment_intent',
        },
        {
          name: 'orders:pending_expired_cron',
          sql: 'SELECT * FROM orders WHERE status = ? AND payment_expires_at < ?',
          expectedIndex: 'idx_orders_status_expiry',
        },
        {
          name: 'payment_intents:by_user_recent',
          sql: 'SELECT * FROM payment_intents WHERE user_id = ? ORDER BY id DESC LIMIT 20',
          expectedIndex: 'idx_payment_intents_user_id',
        },
        {
          name: 'support_tickets:admin_list_status',
          sql: 'SELECT * FROM support_tickets WHERE status = ? ORDER BY updated_at DESC, id DESC LIMIT 50',
          expectedIndex: 'idx_tickets_status_updated',
        },
        {
          name: 'support_tickets:agent_list',
          sql: 'SELECT * FROM support_tickets WHERE site_agent_id = ? ORDER BY updated_at DESC, id DESC LIMIT 50',
          expectedIndex: 'idx_tickets_site_updated',
        },
        {
          name: 'user_sessions:expired_cleanup',
          sql: 'DELETE FROM user_sessions WHERE expires_at < ?',
          expectedIndex: 'idx_user_sessions_expires',
        },
        {
          name: 'admin_audit_logs:by_target',
          sql: 'SELECT * FROM admin_audit_logs WHERE target_type = ? AND target_id = ? ORDER BY id DESC LIMIT 50',
          expectedIndex: 'idx_admin_audit_target',
        },
        {
          name: 'tenant_sso_tickets:revoke_by_user',
          sql: 'DELETE FROM tenant_sso_tickets WHERE user_id = ?',
          expectedIndex: 'idx_tenant_sso_user',
        },
        {
          name: 'agent_withdrawals:admin_by_status',
          sql: 'SELECT * FROM agent_withdrawals WHERE status = ? ORDER BY id DESC LIMIT 50',
          expectedIndex: 'idx_withdrawals_status_id',
        },
        {
          name: 'agent_withdrawals:agent_recent',
          sql: 'SELECT * FROM agent_withdrawals WHERE agent_id = ? ORDER BY id DESC LIMIT 30',
          expectedIndex: 'idx_withdrawals_agent_id',
        },
        {
          name: 'affiliate_ledgers:by_buyer',
          sql: 'SELECT * FROM affiliate_ledgers WHERE buyer_user_id = ? ORDER BY id DESC',
          expectedIndex: 'idx_affiliate_buyer',
        },
      ];

      for (const item of cases) {
        const rows = db.prepare(`EXPLAIN QUERY PLAN ${item.sql}`).all() as Array<{ detail: string }>;
        const plan = rows.map((r) => r.detail).join(' | ');
        expect(plan, `${item.name} should not full-scan: ${plan}`).not.toMatch(/\bSCAN\b/);
        expect(plan, `${item.name} should not use temp B-tree: ${plan}`).not.toContain('TEMP B-TREE');
        expect(plan, `${item.name} should use ${item.expectedIndex}: ${plan}`).toContain(item.expectedIndex);
      }
    } finally {
      db.close();
    }
  });

  it('2. 边缘缓存 Singleflight 合并 24 并发冷启动回源为 1 次 D1 计算，且异常不污染后续槽位', async () => {
    const { store } = installMemoryEdgeCache();
    let computeCount = 0;
    let shouldFail = false;

    const app = new Hono();
    app.get('/api/storefront/bootstrap', (c) =>
      withEdgeCache(
        c,
        15,
        async () => {
          computeCount += 1;
          await new Promise((resolve) => setTimeout(resolve, 25));
          if (shouldFail) throw new Error('simulated transient d1 hiccup');
          return { site: 'AcctHub', version: computeCount };
        },
        { namespace: 'bootstrap', allowedQueryParams: [], tenantScope: 't_0' }
      )
    );

    // 24 路并发同时穿透空缓存 -> 仅触发 1 次回源计算（1 MISS + 23 COALESCED）
    const burst = await Promise.all(
      Array.from({ length: 24 }, () =>
        app.request('https://shop.example.com/api/storefront/bootstrap', {
          headers: { Host: 'shop.example.com' },
        })
      )
    );
    expect(computeCount).toBe(1);
    expect(burst.every((r) => r.status === 200)).toBe(true);
    const cacheStatuses = burst.map((r) => r.headers.get('X-Edge-Cache'));
    expect(cacheStatuses.filter((s) => s === 'MISS')).toHaveLength(1);
    expect(cacheStatuses.filter((s) => s === 'COALESCED')).toHaveLength(23);
    expect(burst[0].headers.get('Cache-Control')).toContain('stale-while-revalidate=30');
    expect(store.size).toBe(1);

    // 后续请求直接命中 Edge Cache HIT
    const hitRes = await app.request('https://shop.example.com/api/storefront/bootstrap', {
      headers: { Host: 'shop.example.com' },
    });
    expect(hitRes.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(computeCount).toBe(1);

    // 回源异常时自动清理 in-flight 槽位，后续请求可正常恢复
    bumpEdgeCacheVersion({ scope: 'bootstrap', tenantAgentId: 0 });
    shouldFail = true;
    const failedRes = await app.request('https://shop.example.com/api/storefront/bootstrap', {
      headers: { Host: 'shop.example.com' },
    });
    expect(failedRes.status).toBe(500);
    expect(computeCount).toBe(2);

    shouldFail = false;
    const recoveredRes = await app.request('https://shop.example.com/api/storefront/bootstrap', {
      headers: { Host: 'shop.example.com' },
    });
    expect(recoveredRes.status).toBe(200);
    expect(recoveredRes.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(computeCount).toBe(3);
  });

  it('3. 主站 t_0 与分站 t_N 独立命名空间失效隔离，以及路径级精准失效映射阻断无关写操作穿透', async () => {
    installMemoryEdgeCache();
    let mainBootCount = 0;
    let mainHelpCount = 0;
    let subBootCount = 0;
    let subCatalogCount = 0;

    const app = new Hono();
    app.get('/main/bootstrap', (c) =>
      withEdgeCache(c, 15, async () => ({ v: ++mainBootCount }), {
        namespace: 'bootstrap',
        tenantScope: 't_0',
      })
    );
    app.get('/main/help', (c) =>
      withEdgeCache(c, 30, async () => ({ v: ++mainHelpCount }), {
        namespace: 'help',
        tenantScope: 't_0',
      })
    );
    app.get('/sub/bootstrap', (c) =>
      withEdgeCache(c, 15, async () => ({ v: ++subBootCount }), {
        namespace: 'bootstrap',
        tenantScope: 't_42',
      })
    );
    app.get('/sub/catalog', (c) =>
      withEdgeCache(c, 10, async () => ({ v: ++subCatalogCount }), {
        namespace: 'catalog',
        tenantScope: 't_42',
      })
    );

    // 预热全部 4 个缓存槽位
    await Promise.all([
      app.request('https://main.example.com/main/bootstrap', { headers: { Host: 'main.example.com' } }),
      app.request('https://main.example.com/main/help', { headers: { Host: 'main.example.com' } }),
      app.request('https://sub.example.com/sub/bootstrap', { headers: { Host: 'sub.example.com' } }),
      app.request('https://sub.example.com/sub/catalog', { headers: { Host: 'sub.example.com' } }),
    ]);

    // 仅失效主站 t_0 的 bootstrap（如主站 OAuth 配置变更），分站 t_42 与主站 help 保持 HIT
    bumpEdgeCacheVersion({ scope: 'bootstrap', tenantAgentId: 0 });
    const afterMainBootBump = await Promise.all([
      app.request('https://main.example.com/main/bootstrap', { headers: { Host: 'main.example.com' } }),
      app.request('https://main.example.com/main/help', { headers: { Host: 'main.example.com' } }),
      app.request('https://sub.example.com/sub/bootstrap', { headers: { Host: 'sub.example.com' } }),
      app.request('https://sub.example.com/sub/catalog', { headers: { Host: 'sub.example.com' } }),
    ]);
    expect(afterMainBootBump.map((r) => r.headers.get('X-Edge-Cache'))).toEqual([
      'MISS',
      'HIT',
      'HIT',
      'HIT',
    ]);

    // 仅失效分站 t_42 的 catalog，其余 3 槽保持 HIT
    bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: 42 });
    const afterSubCatalogBump = await Promise.all([
      app.request('https://main.example.com/main/bootstrap', { headers: { Host: 'main.example.com' } }),
      app.request('https://main.example.com/main/help', { headers: { Host: 'main.example.com' } }),
      app.request('https://sub.example.com/sub/bootstrap', { headers: { Host: 'sub.example.com' } }),
      app.request('https://sub.example.com/sub/catalog', { headers: { Host: 'sub.example.com' } }),
    ]);
    expect(afterSubCatalogBump.map((r) => r.headers.get('X-Edge-Cache'))).toEqual([
      'HIT',
      'HIT',
      'HIT',
      'MISS',
    ]);

    // 路径级精准失效映射校验：无关管理/代理写操作返回 null，不触发任何商城缓存击穿
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/tickets/12/reply', null)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/members/5/adjust-balance', null)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/webhooks', null)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/2fa/enable', null)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/withdrawals', 42)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/tickets/9/reply', 42)).toBeNull();

    expect(resolveEdgeCacheInvalidationForPath('/api/admin/products/1/cards', null)).toEqual({
      scope: 'catalog',
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/help', null)).toEqual({ scope: 'help' });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/pricing/batch', 42)).toEqual({
      scope: 'catalog',
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/brand', 42)).toEqual({
      scope: 'bootstrap',
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/orders', null)).toEqual({ scope: 'catalog' });
  });
});
