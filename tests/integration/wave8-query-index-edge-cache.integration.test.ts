import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bumpEdgeCacheVersion, withEdgeCache } from '../../worker/infra/security';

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

describe('Wave 8 Drizzle 查询索引覆盖与边缘缓存命中率对抗回归', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('1. 11 条高频参数化热查询全部命中索引，零全表 SCAN 且零 TEMP B-TREE 排序', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      const sql = readFileSync(join(process.cwd(), 'migrations', '0000_accthub_baseline.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) db.exec(s);
      }

      const cases: Array<{ name: string; sql: string; expectedIndex: string; requireCovering?: boolean }> = [
        {
          name: 'storefront:loadAvailableCardCountsByProduct',
          sql: 'SELECT product_id, count(*), MAX(CASE WHEN is_loop = 1 THEN 1 ELSE 0 END) FROM product_cards WHERE status = ? GROUP BY product_id',
          expectedIndex: 'idx_cards_status_prod_spec_loop',
          requireCovering: true,
        },
        {
          name: 'storefront:loadAvailableCardCountForProduct',
          sql: 'SELECT count(*), MAX(CASE WHEN is_loop = 1 THEN 1 ELSE 0 END) FROM product_cards WHERE product_id = ? AND status = ?',
          expectedIndex: 'idx_cards_status_prod_spec_loop',
          requireCovering: true,
        },
        {
          name: 'storefront:loadAvailableCardCountsBySpec',
          sql: 'SELECT spec_id, count(*), MAX(CASE WHEN is_loop = 1 THEN 1 ELSE 0 END) FROM product_cards WHERE product_id = ? AND status = ? GROUP BY spec_id',
          expectedIndex: 'idx_cards_status_prod_spec_loop',
          requireCovering: true,
        },
        {
          name: 'storefront:loadHealthyUpstreamStockMapsRepo',
          sql: 'SELECT b.product_id, b.spec_id FROM product_upstream_bindings b INNER JOIN upstream_sources s ON s.id = b.source_id WHERE b.is_enabled = ? AND b.circuit_broken_reason = ? AND s.status = ?',
          expectedIndex: 'idx_bindings_healthy_enabled',
          requireCovering: true,
        },
        {
          name: 'storefront:findActiveCouponByCode',
          sql: 'SELECT * FROM coupons WHERE owner_agent_id = ? AND code = ? AND is_active = ? LIMIT 1',
          expectedIndex: 'uq_coupons_owner_code',
        },
        {
          name: 'account:loadAccountSummaryStats_openTickets',
          sql: 'SELECT count(*) FROM support_tickets WHERE user_id = ? AND status NOT IN (?, ?)',
          expectedIndex: 'idx_tickets_user_status',
          requireCovering: true,
        },
        {
          name: 'account:listMemberTickets',
          sql: 'SELECT * FROM support_tickets WHERE user_id = ? AND site_agent_id = ? ORDER BY updated_at DESC, id DESC LIMIT 50',
          expectedIndex: 'idx_tickets_user_site_updated',
        },
        {
          name: 'account:listMemberOrdersWithWarranty',
          sql: 'SELECT o.*, p.warranty_type FROM orders o LEFT JOIN products p ON p.id = o.product_id WHERE o.user_id = ? ORDER BY o.id DESC LIMIT 20',
          expectedIndex: 'idx_orders_user_id',
        },
        {
          name: 'risk:countDeliveredCardsInWindowRepo',
          sql: 'SELECT COALESCE(SUM(quantity), 0) FROM orders WHERE status IN (?, ?) AND created_at >= ?',
          expectedIndex: 'idx_orders_status_created',
        },
        {
          name: 'payment:pendingExpiredIntents',
          sql: 'SELECT * FROM payment_intents WHERE status = ? AND expires_at < ?',
          expectedIndex: 'idx_payment_intents_status_expiry',
        },
        {
          name: 'cards:byOrderNo',
          sql: 'SELECT * FROM product_cards WHERE order_no = ?',
          expectedIndex: 'idx_cards_order_no',
        },
      ];

      for (const item of cases) {
        const rows = db.prepare(`EXPLAIN QUERY PLAN ${item.sql}`).all() as Array<{ detail: string }>;
        const plan = rows.map((r) => r.detail).join(' | ');
        expect(plan, `${item.name} should not full-scan: ${plan}`).not.toMatch(/\bSCAN\b/);
        expect(plan, `${item.name} should not use temp B-tree: ${plan}`).not.toContain('TEMP B-TREE');
        expect(plan, `${item.name} should use ${item.expectedIndex}: ${plan}`).toContain(item.expectedIndex);
        if (item.requireCovering) {
          expect(plan, `${item.name} should use COVERING INDEX: ${plan}`).toContain('COVERING INDEX');
        }
      }
    } finally {
      db.close();
    }
  });

  it('2. 边缘缓存规范化查询键过滤无关追踪参数并支持 ETag/304 协商', async () => {
    const { store } = installMemoryEdgeCache();
    let computeCount = 0;

    const app = new Hono();
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(
        c,
        10,
        async () => {
          computeCount++;
          return { items: [{ id: 1, title: 'Pro' }], version: computeCount };
        },
        {
          namespace: 'catalog',
          allowedQueryParams: ['category', 'q', 'tag'],
          tenantScope: 't_0',
        }
      )
    );

    const r1 = await app.request('https://shop.example.com/api/storefront/products?category=featured&q=gpt', {
      headers: { Host: 'shop.example.com' },
    });
    expect(r1.status).toBe(200);
    expect(r1.headers.get('X-Edge-Cache')).toBe('MISS');
    const etag = r1.headers.get('ETag');
    expect(etag).toMatch(/^W\/"/);
    expect(computeCount).toBe(1);

    // 参数乱序 + 注入 utm 追踪参数 + 空参数，必须命中同一缓存键，防缓存碎片化 DoS
    const r2 = await app.request(
      'https://shop.example.com/api/storefront/products?utm_source=ads&q=gpt&tag=&category=featured&_v=hack',
      { headers: { Host: 'shop.example.com' } }
    );
    expect(r2.status).toBe(200);
    expect(r2.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(computeCount).toBe(1);
    expect(store.size).toBe(1);

    // 携带匹配 If-None-Match 命中 304 Not Modified，零响应体回传
    const r3 = await app.request('https://shop.example.com/api/storefront/products?category=featured&q=gpt', {
      headers: { Host: 'shop.example.com', 'If-None-Match': etag ?? '' },
    });
    expect(r3.status).toBe(304);
    expect(r3.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(await r3.text()).toBe('');

    // nocache=1 强制穿透且返回 no-store
    const r4 = await app.request(
      'https://shop.example.com/api/storefront/products?category=featured&q=gpt&nocache=1',
      { headers: { Host: 'shop.example.com' } }
    );
    expect(r4.status).toBe(200);
    expect(r4.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(r4.headers.get('Cache-Control')).toBe('no-store');
    expect(computeCount).toBe(2);
  });

  it('3. 边缘缓存按命名空间与租户精准失效，下单不穿透 bootstrap/help 且分站写入不波及他站', async () => {
    installMemoryEdgeCache();
    let bootstrapCalls = 0;
    let catalogCalls = 0;
    let tenantACalls = 0;
    let tenantBCalls = 0;

    const app = new Hono();
    app.get('/api/storefront/bootstrap', (c) => {
      const tid = c.req.header('X-Test-Tenant') || '0';
      return withEdgeCache(
        c,
        15,
        async () => {
          if (tid === '101') tenantACalls++;
          else if (tid === '202') tenantBCalls++;
          else bootstrapCalls++;
          return { tid };
        },
        { namespace: 'bootstrap', allowedQueryParams: [], tenantScope: `t_${tid}` }
      );
    });
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(
        c,
        10,
        async () => {
          catalogCalls++;
          return { catalogCalls };
        },
        { namespace: 'catalog', allowedQueryParams: ['category'], tenantScope: 't_0' }
      )
    );

    // 预热主站 bootstrap + catalog 及分站 101 / 202
    await app.request('https://main.test/api/storefront/bootstrap', { headers: { Host: 'main.test' } });
    await app.request('https://main.test/api/storefront/products', { headers: { Host: 'main.test' } });
    await app.request('https://a.test/api/storefront/bootstrap', {
      headers: { Host: 'a.test', 'X-Test-Tenant': '101' },
    });
    await app.request('https://b.test/api/storefront/bootstrap', {
      headers: { Host: 'b.test', 'X-Test-Tenant': '202' },
    });
    expect([bootstrapCalls, catalogCalls, tenantACalls, tenantBCalls]).toEqual([1, 1, 1, 1]);

    // 模拟下单仅失效 catalog 命名空间：catalog MISS，bootstrap 保持 HIT
    bumpEdgeCacheVersion({ scope: 'catalog' });
    const catAfterOrder = await app.request('https://main.test/api/storefront/products', {
      headers: { Host: 'main.test' },
    });
    const bootAfterOrder = await app.request('https://main.test/api/storefront/bootstrap', {
      headers: { Host: 'main.test' },
    });
    expect(catAfterOrder.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(bootAfterOrder.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(catalogCalls).toBe(2);
    expect(bootstrapCalls).toBe(1);

    // 模拟分站 101 后台保存配置：仅分站 101 失效，分站 202 与主站继续 HIT
    bumpEdgeCacheVersion({ scope: 'all', tenantAgentId: 101 });
    const aAfter = await app.request('https://a.test/api/storefront/bootstrap', {
      headers: { Host: 'a.test', 'X-Test-Tenant': '101' },
    });
    const bAfter = await app.request('https://b.test/api/storefront/bootstrap', {
      headers: { Host: 'b.test', 'X-Test-Tenant': '202' },
    });
    expect(aAfter.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(bAfter.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(tenantACalls).toBe(2);
    expect(tenantBCalls).toBe(1);
  });
});
