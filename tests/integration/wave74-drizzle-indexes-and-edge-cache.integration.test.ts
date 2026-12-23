import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bumpEdgeCacheVersion,
  resetEdgeCacheInFlightForTest,
  resolveEdgeCacheInvalidationForPath,
  withEdgeCache,
} from '../../worker/infra/edge-cache';

const baselineSqlPath = resolve(process.cwd(), 'migrations/0000_accthub_baseline.sql');

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const cache: Pick<Cache, 'match' | 'put' | 'delete'> = {
    async match(request: RequestInfo | URL) {
      const key =
        typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
      const found = store.get(key);
      return found ? found.clone() : undefined;
    },
    async put(request: RequestInfo | URL, response: Response) {
      const key =
        typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
      store.set(key, response.clone());
    },
    async delete(request: RequestInfo | URL) {
      const key =
        typeof request === 'string' ? request : request instanceof URL ? request.toString() : request.url;
      return store.delete(key);
    },
  };
  Object.defineProperty(globalThis, 'caches', {
    configurable: true,
    writable: true,
    value: { default: cache },
  });
  return store;
}

function explain(db: DatabaseSync, sqlText: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all() as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' | ');
}

describe('Wave 74: Drizzle 覆盖索引覆盖率与边缘缓存精准失效', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
  });

  it('1. 前台 bootstrap 商品计数与分站隐藏覆写查询命中纯 COVERING INDEX，零回表且零临时排序', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(baselineSqlPath, 'utf8'));

    const mainBootstrapPlan = explain(
      db,
      'SELECT id, category_id, is_featured FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id = 0'
    );
    expect(mainBootstrapPlan).toContain('COVERING INDEX idx_products_bootstrap_counts');
    expect(mainBootstrapPlan).not.toContain('SCAN ');
    expect(mainBootstrapPlan).not.toContain('TEMP B-TREE');

    const subAgentBootstrapPlan = explain(
      db,
      'SELECT id, category_id, is_featured FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id IN (0, 2)'
    );
    expect(subAgentBootstrapPlan).toContain('COVERING INDEX idx_products_bootstrap_counts');
    expect(subAgentBootstrapPlan).not.toContain('SCAN ');

    const hiddenOverridesPlan = explain(
      db,
      'SELECT product_id FROM agent_product_overrides WHERE agent_id = 2 AND is_listed = 0'
    );
    expect(hiddenOverridesPlan).toContain('COVERING INDEX idx_agent_prod_overrides_agent_listed');
    expect(hiddenOverridesPlan).not.toContain('SCAN ');

    const announcementsPlan = explain(
      db,
      "SELECT * FROM announcements WHERE is_active = 1 AND owner_agent_id = 0 AND audience = 'storefront' ORDER BY is_pinned DESC, id DESC"
    );
    expect(announcementsPlan).toContain('idx_announcements_owner_aud');
    expect(announcementsPlan).not.toContain('TEMP B-TREE');

    db.close();
  });

  it('2. 分站直收订单补扣发卡路径触发全局 catalog 失效，普通分站订单路径仍零穿透', () => {
    expect(
      resolveEdgeCacheInvalidationForPath('/api/agent/orders/ORD-20261214-001/retry-funding', 42)
    ).toEqual({
      scope: 'catalog',
    });
    expect(
      resolveEdgeCacheInvalidationForPath('/api/agent/orders/ORD-20261214-001/retry-funding/', null)
    ).toEqual({
      scope: 'catalog',
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/orders/ORD-20261214-001/note', 42)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/orders', 42)).toBeNull();
  });

  it('3. 后台分类与分类分组写操作仅失效 bootstrap + catalog，保留 help 边缘缓存命中', async () => {
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/categories/12', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/category-groups/3', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });

    installMemoryEdgeCache();
    let bootstrapHits = 0;
    let catalogHits = 0;
    let helpHits = 0;

    const app = new Hono();
    app.get('/api/storefront/bootstrap', (c) =>
      withEdgeCache(c, 15, async () => ({ v: ++bootstrapHits }), {
        namespace: 'bootstrap',
        allowedQueryParams: [],
        tenantScope: 't_0',
      })
    );
    app.get('/api/storefront/products', (c) =>
      withEdgeCache(c, 10, async () => ({ v: ++catalogHits }), {
        namespace: 'catalog',
        allowedQueryParams: [],
        tenantScope: 't_0',
      })
    );
    app.get('/api/storefront/help', (c) =>
      withEdgeCache(c, 30, async () => ({ v: ++helpHits }), {
        namespace: 'help',
        allowedQueryParams: [],
        tenantScope: 't_0',
      })
    );

    const headers = { Host: 'shop.example.com' };
    await app.request('https://shop.example.com/api/storefront/bootstrap', { headers });
    await app.request('https://shop.example.com/api/storefront/products', { headers });
    const helpWarm = await app.request('https://shop.example.com/api/storefront/help', { headers });
    const helpEtag = helpWarm.headers.get('ETag') ?? '';

    const invalidation = resolveEdgeCacheInvalidationForPath('/api/admin/categories/12', null);
    expect(invalidation).not.toBeNull();
    if (invalidation) bumpEdgeCacheVersion(invalidation);

    const b2 = await app.request('https://shop.example.com/api/storefront/bootstrap', { headers });
    const p2 = await app.request('https://shop.example.com/api/storefront/products', { headers });
    const h2 = await app.request('https://shop.example.com/api/storefront/help', {
      headers: { ...headers, 'If-None-Match': helpEtag },
    });

    expect(b2.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(p2.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(h2.status).toBe(304);
    expect(h2.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(bootstrapHits).toBe(2);
    expect(catalogHits).toBe(2);
    expect(helpHits).toBe(1);
  });

  it('4. retry-funding 触发全局 catalog 失效时同时刷新主站与分站商品缓存，零波及 bootstrap', async () => {
    installMemoryEdgeCache();
    let mainCatalog = 0;
    let agentCatalog = 0;
    let agentBootstrap = 0;

    const app = new Hono();
    app.get('/api/storefront/products', (c) => {
      const tid = c.req.header('X-Tenant-Id') || '0';
      return withEdgeCache(c, 10, async () => ({ v: tid === '0' ? ++mainCatalog : ++agentCatalog }), {
        namespace: 'catalog',
        allowedQueryParams: [],
        tenantScope: `t_${tid}`,
      });
    });
    app.get('/api/storefront/bootstrap', (c) => {
      const tid = c.req.header('X-Tenant-Id') || '0';
      return withEdgeCache(c, 15, async () => ({ v: ++agentBootstrap }), {
        namespace: 'bootstrap',
        allowedQueryParams: [],
        tenantScope: `t_${tid}`,
      });
    });

    await app.request('https://main.example.com/api/storefront/products', {
      headers: { Host: 'main.example.com', 'X-Tenant-Id': '0' },
    });
    await app.request('https://agent.example.com/api/storefront/products', {
      headers: { Host: 'agent.example.com', 'X-Tenant-Id': '42' },
    });
    await app.request('https://agent.example.com/api/storefront/bootstrap', {
      headers: { Host: 'agent.example.com', 'X-Tenant-Id': '42' },
    });

    const target = resolveEdgeCacheInvalidationForPath('/api/agent/orders/ORD-99/retry-funding', 42);
    expect(target).toEqual({ scope: 'catalog' });
    if (target) bumpEdgeCacheVersion(target);

    const m2 = await app.request('https://main.example.com/api/storefront/products', {
      headers: { Host: 'main.example.com', 'X-Tenant-Id': '0' },
    });
    const a2 = await app.request('https://agent.example.com/api/storefront/products', {
      headers: { Host: 'agent.example.com', 'X-Tenant-Id': '42' },
    });
    const b2 = await app.request('https://agent.example.com/api/storefront/bootstrap', {
      headers: { Host: 'agent.example.com', 'X-Tenant-Id': '42' },
    });

    expect(m2.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(a2.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(b2.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(mainCatalog).toBe(2);
    expect(agentCatalog).toBe(2);
    expect(agentBootstrap).toBe(1);
  });
});
