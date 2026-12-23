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

describe('Wave 82: 上游绑定聚合覆盖索引与边缘缓存精准路径失效', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
  });

  it('[W82-1] 总控概览上游绑定库存聚合查询命中纯 COVERING INDEX，零回表且零临时 B-TREE 排序', () => {
    const db = new DatabaseSync(':memory:');
    db.exec(readFileSync(baselineSqlPath, 'utf8'));

    const plan = explain(
      db,
      'SELECT product_id, count(*), COALESCE(SUM(cached_stock), 0) FROM product_upstream_bindings WHERE product_id IN (1, 2, 3) AND is_enabled = 1 GROUP BY product_id'
    );
    expect(plan).toContain('COVERING INDEX idx_bindings_prod_enabled_stock');
    expect(plan).not.toContain('SCAN ');
    expect(plan).not.toContain('TEMP B-TREE');

    db.close();
  });

  it('[W82-2] /api/admin/groups 仅失效 bootstrap+catalog 保留 help，/api/admin/agent-tiers 零公开缓存穿透', () => {
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/groups', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/groups/reorder', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/groups/9', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/agent-tiers', null)).toBeNull();
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/agent-tiers/4', null)).toBeNull();
  });

  it('[W82-3] 商品主体与分站私有商品/分类写操作同步刷新 bootstrap+catalog，卡密补库仅失效 catalog', () => {
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/products', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/products/18', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/products/18/cards', null)).toEqual({
      scope: 'catalog',
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/private-products', 42)).toEqual({
      scope: ['bootstrap', 'catalog'],
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/private-products/99', 42)).toEqual({
      scope: ['bootstrap', 'catalog'],
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/private-products/99/cards', 42)).toEqual({
      scope: 'catalog',
      tenantAgentId: 42,
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/agent/private-categories/7', 42)).toEqual({
      scope: ['bootstrap', 'catalog'],
      tenantAgentId: 42,
    });
  });

  it('[W82-4] saas-config/saas-policy/settings 写入缩小失效范围，help 边缘缓存保持 100% HIT 与 304 协商', async () => {
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/saas-config', null)).toEqual({
      scope: 'bootstrap',
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/saas-policy', null)).toEqual({
      scope: ['bootstrap', 'catalog'],
    });
    expect(resolveEdgeCacheInvalidationForPath('/api/admin/settings', null)).toEqual({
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

    const saasCfgTarget = resolveEdgeCacheInvalidationForPath('/api/admin/saas-config', null);
    if (saasCfgTarget) bumpEdgeCacheVersion(saasCfgTarget);

    const bAfterCfg = await app.request('https://shop.example.com/api/storefront/bootstrap', { headers });
    const cAfterCfg = await app.request('https://shop.example.com/api/storefront/products', { headers });
    const hAfterCfg = await app.request('https://shop.example.com/api/storefront/help', {
      headers: { ...headers, 'If-None-Match': helpEtag },
    });

    expect(bAfterCfg.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(cAfterCfg.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(hAfterCfg.status).toBe(304);
    expect(hAfterCfg.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(bootstrapHits).toBe(2);
    expect(catalogHits).toBe(1);
    expect(helpHits).toBe(1);

    const saasPolicyTarget = resolveEdgeCacheInvalidationForPath('/api/admin/saas-policy', null);
    if (saasPolicyTarget) bumpEdgeCacheVersion(saasPolicyTarget);

    const bAfterPolicy = await app.request('https://shop.example.com/api/storefront/bootstrap', { headers });
    const cAfterPolicy = await app.request('https://shop.example.com/api/storefront/products', { headers });
    const hAfterPolicy = await app.request('https://shop.example.com/api/storefront/help', {
      headers: { ...headers, 'If-None-Match': helpEtag },
    });

    expect(bAfterPolicy.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(cAfterPolicy.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(hAfterPolicy.status).toBe(304);
    expect(helpHits).toBe(1);
  });
});
