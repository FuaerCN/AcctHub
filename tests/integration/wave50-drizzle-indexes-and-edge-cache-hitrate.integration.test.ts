import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  bumpEdgeCacheVersion,
  resetEdgeCacheInFlightForTest,
  withEdgeCache,
} from '../../worker/infra/security';

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 50：Drizzle OAuth/代理价/退款互斥覆盖索引 + 边缘缓存分命名空间淘汰水位防惊群', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    vi.unstubAllGlobals();
  });

  it('1. 6 条 Wave 48/目录级联/商城等级折扣/退款互斥热查询全部命中精确索引或 COVERING INDEX（0 SCAN / 0 TEMP B-TREE）', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      const sql = readFileSync(join(process.cwd(), 'migrations', '0000_accthub_baseline.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) db.exec(s);
      }

      const cases: Array<[string, string, string, boolean]> = [
        [
          'oauth_tickets_by_user',
          'DELETE FROM oauth_exchange_tickets WHERE user_id = 42',
          'idx_oauth_tickets_user',
          false,
        ],
        [
          'oauth_states_by_bind_user',
          'DELETE FROM oauth_auth_states WHERE bind_user_id = 42',
          'idx_oauth_states_bind_user',
          false,
        ],
        [
          'agent_product_prices_by_prod',
          'DELETE FROM agent_product_prices WHERE product_id = 7',
          'idx_agent_prod_prices_product',
          false,
        ],
        [
          'agent_product_overrides_by_prod',
          'DELETE FROM agent_product_overrides WHERE product_id = 7',
          'idx_agent_prod_overrides_product',
          false,
        ],
        [
          'agent_tiers_storefront_covering',
          'SELECT discount_rate FROM agent_tiers WHERE owner_agent_id = 0 ORDER BY level_rank ASC',
          'idx_agent_tiers_owner_rank',
          true,
        ],
        [
          'order_refunds_active_mutex_pk',
          "SELECT order_no FROM order_refunds WHERE order_no = 'AH-W50-1' AND status != 'failed' LIMIT 1",
          'sqlite_autoindex_order_refunds_1',
          false,
        ],
      ];

      for (const [name, querySql, expectedIndex, expectCovering] of cases) {
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${querySql}`)
          .all()
          .map((r) => String((r as { detail?: string }).detail || ''))
          .join(' | ');
        expect(plan, `[${name}] 应命中索引 ${expectedIndex}，实际: ${plan}`).toContain(expectedIndex);
        expect(plan, `[${name}] 不应发生全表 SCAN，实际: ${plan}`).not.toMatch(/\bSCAN\b/);
        expect(plan, `[${name}] 不应产生 TEMP B-TREE，实际: ${plan}`).not.toContain('TEMP B-TREE');
        if (expectCovering) {
          expect(plan, `[${name}] 应命中 COVERING INDEX，实际: ${plan}`).toContain('COVERING INDEX');
        }
      }
    } finally {
      db.close();
    }
  });

  it('2. catalog 命名空间高频租户淘汰水位严格隔离，绝不跨命名空间误杀冷租户 bootstrap 与 help 边缘缓存', async () => {
    installMemoryEdgeCache();
    let bootstrapComputes = 0;
    let helpComputes = 0;
    let catalogComputes = 0;

    const app = new Hono();
    app.get('/api/storefront/bootstrap', (c) =>
      withEdgeCache(c, 15, async () => ({ ns: 'bootstrap', n: ++bootstrapComputes }), {
        namespace: 'bootstrap',
        allowedQueryParams: [],
        tenantScope: 't_99999',
      })
    );
    app.get('/api/storefront/help', (c) =>
      withEdgeCache(c, 30, async () => ({ ns: 'help', n: ++helpComputes }), {
        namespace: 'help',
        allowedQueryParams: [],
        tenantScope: 't_99999',
      })
    );
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(c, 10, async () => ({ ns: 'catalog', n: ++catalogComputes }), {
        namespace: 'catalog',
        allowedQueryParams: [],
        tenantScope: 't_99999',
      })
    );

    // 1) 预热冷租户 t_99999 的三大命名空间缓存
    const b1 = await app.request('https://cold.example.test/api/storefront/bootstrap');
    const h1 = await app.request('https://cold.example.test/api/storefront/help');
    const c1 = await app.request('https://cold.example.test/api/storefront/products');
    expect(b1.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(h1.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(c1.headers.get('X-Edge-Cache')).toBe('MISS');

    // 2) 触发 2,100 个其他租户的 catalog 写操作，强制超过 MAX_TENANT_CACHE_GEN_ENTRIES(2048) 淘汰水位
    for (let i = 1; i <= 2100; i++) {
      bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: i });
    }

    // 3) 冷租户 t_99999 的 bootstrap 与 help 必须保持 HIT（零跨命名空间惊群），仅 catalog 水位前进
    const b2 = await app.request('https://cold.example.test/api/storefront/bootstrap');
    const h2 = await app.request('https://cold.example.test/api/storefront/help');
    const c2 = await app.request('https://cold.example.test/api/storefront/products');
    expect(b2.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(h2.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(c2.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(bootstrapComputes).toBe(1);
    expect(helpComputes).toBe(1);
    expect(catalogComputes).toBe(2);
  });

  it('3. HEAD 冷探测复用边缘缓存写入，随后 GET 零计算直接 HIT 并支持 If-None-Match 304 协商', async () => {
    installMemoryEdgeCache();
    let computes = 0;

    const app = new Hono();
    app.on(['GET', 'HEAD'], '/api/storefront/help', (c) =>
      withEdgeCache(c, 30, async () => ({ ok: true, seq: ++computes }), {
        namespace: 'help',
        allowedQueryParams: [],
        tenantScope: 't_500',
      })
    );

    const headRes = await app.request('https://head.example.test/api/storefront/help', { method: 'HEAD' });
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe('');
    const etag = headRes.headers.get('ETag') ?? '';
    expect(etag).toMatch(/^W\/"/);
    expect(computes).toBe(1);

    const getRes = await app.request('https://head.example.test/api/storefront/help');
    expect(getRes.status).toBe(200);
    expect(getRes.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(await getRes.json()).toEqual({ ok: true, seq: 1 });
    expect(computes).toBe(1);

    const notModRes = await app.request('https://head.example.test/api/storefront/help', {
      headers: { 'If-None-Match': etag },
    });
    expect(notModRes.status).toBe(304);
    expect(notModRes.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(computes).toBe(1);
  });
});
