import type { Context } from 'hono';

// =========================================================================
// Cloudflare Edge Cache API 辅助
// 按 Host + 租户 + 命名空间 + 规范化查询键隔离，支持 Singleflight 并发合并与 ETag/304 协商
// =========================================================================

export type EdgeCacheNamespace = 'bootstrap' | 'catalog' | 'help';

/** 内部响应头标记：当 POST 检查类端点未产生任何库存或状态变更时跳过边缘缓存失效 */
export const EDGE_CACHE_SKIP_INVALIDATION_HEADER = 'X-Edge-Cache-Skip-Invalidation';

export interface EdgeCacheOptions {
  namespace?: EdgeCacheNamespace;
  allowedQueryParams?: readonly string[];
  tenantScope?: string;
  canonicalPath?: string;
  normalizeQueryParam?: (key: string, value: string) => string;
}

export type EdgeCacheInvalidationScope = 'all' | EdgeCacheNamespace | readonly EdgeCacheNamespace[];

export interface EdgeCacheInvalidationTarget {
  scope: EdgeCacheInvalidationScope;
  tenantAgentId?: number | null;
}

const initGen = Date.now();
const globalEdgeCacheGenerations: Record<EdgeCacheNamespace, number> = {
  bootstrap: initGen,
  catalog: initGen,
  help: initGen,
};
const tenantEdgeCacheGenerations = new Map<string, number>();
const MAX_TENANT_CACHE_GEN_ENTRIES = 2048;
const tenantEvictionFloorVersions: Record<EdgeCacheNamespace, number> = {
  bootstrap: 0,
  catalog: 0,
  help: 0,
};

interface CoalescedPayload {
  body: string;
  etag: string;
}

const inFlightEdgeCacheComputes = new Map<string, Promise<CoalescedPayload>>();
const MAX_IN_FLIGHT_EDGE_COMPUTES = 512;

function nextVersion(prev: number): number {
  return Math.max(prev + 1, Date.now());
}

function resolveTargetNamespaces(scope: EdgeCacheInvalidationScope): readonly EdgeCacheNamespace[] {
  if (scope === 'all') return ['bootstrap', 'catalog', 'help'];
  if (typeof scope === 'string') return [scope];
  return scope;
}

/** 后台或分站写操作成功后按命名空间与租户粒度递增缓存世代号（支持主站 tenantAgentId = 0 与分站 > 0 独立失效） */
export function bumpEdgeCacheVersion(opts?: {
  scope?: EdgeCacheInvalidationScope;
  tenantAgentId?: number | null;
}): void {
  const scope = opts?.scope ?? 'all';
  const namespaces = resolveTargetNamespaces(scope);
  if (namespaces.length === 0) return;
  const tenantId = opts?.tenantAgentId;
  if (typeof tenantId === 'number' && Number.isFinite(tenantId) && tenantId >= 0) {
    for (const ns of namespaces) {
      const key = `${tenantId}:${ns}`;
      const prev = Math.max(
        tenantEdgeCacheGenerations.get(key) ?? 0,
        tenantEvictionFloorVersions[ns],
        globalEdgeCacheGenerations[ns]
      );
      tenantEdgeCacheGenerations.delete(key);
      tenantEdgeCacheGenerations.set(key, nextVersion(prev));
    }
    while (tenantEdgeCacheGenerations.size > MAX_TENANT_CACHE_GEN_ENTRIES) {
      const oldest = tenantEdgeCacheGenerations.keys().next().value;
      if (oldest === undefined) break;
      const evictedVer = tenantEdgeCacheGenerations.get(oldest) ?? 0;
      const sep = oldest.indexOf(':');
      const evictedNs = (sep >= 0 ? oldest.slice(sep + 1) : '') as EdgeCacheNamespace;
      if (
        (evictedNs === 'bootstrap' || evictedNs === 'catalog' || evictedNs === 'help') &&
        evictedVer > tenantEvictionFloorVersions[evictedNs]
      ) {
        tenantEvictionFloorVersions[evictedNs] = evictedVer;
      }
      tenantEdgeCacheGenerations.delete(oldest);
    }
    return;
  }

  if (scope === 'all') {
    const next = nextVersion(
      Math.max(
        globalEdgeCacheGenerations.bootstrap,
        globalEdgeCacheGenerations.catalog,
        globalEdgeCacheGenerations.help
      )
    );
    globalEdgeCacheGenerations.bootstrap = next;
    globalEdgeCacheGenerations.catalog = next;
    globalEdgeCacheGenerations.help = next;
    return;
  }
  for (const ns of namespaces) {
    globalEdgeCacheGenerations[ns] = nextVersion(globalEdgeCacheGenerations[ns]);
  }
}

/** 仅限单元测试：清理进程内 Singleflight 表 */
export function resetEdgeCacheInFlightForTest(): void {
  inFlightEdgeCacheComputes.clear();
}

const ADMIN_NO_STOREFRONT_CACHE_PREFIXES = [
  '/api/admin/members',
  '/api/admin/tickets',
  '/api/admin/audit-logs',
  '/api/admin/webhooks',
  '/api/admin/mail-test',
  '/api/admin/notify-',
  '/api/admin/2fa',
  '/api/admin/finance',
  '/api/admin/withdrawals',
  '/api/admin/cdks',
  '/api/admin/coupons',
  '/api/admin/ai',
  '/api/admin/risk/ip-blacklist',
  '/api/admin/risk/test-alert',
  '/api/admin/downline-popup-history',
  '/api/admin/refund-policy',
  '/api/admin/agent-tiers',
] as const;

const ADMIN_DIAGNOSTIC_OR_MAIL_ONLY_RE =
  /^\/api\/admin\/(?:orders\/[^/]+\/resend-email|upstreams\/\d+\/(?:test|balance)|upstreams\/tickets\/\d+\/retry-replacement-email|upstreams\/local-orders\/[^/]+\/(?:manual-fulfill|refund-balance))\/?$/;

const ADMIN_AGENT_DETAIL_RE = /^\/api\/admin\/agents\/(\d+)(?:\/|$)/;
const ADMIN_PRODUCT_CARDS_RE = /^\/api\/admin\/products\/[^/]+\/cards(?:\/|$)/;
const AGENT_PRIVATE_PRODUCT_CARDS_RE = /^\/api\/agent\/private-products\/[^/]+\/cards(?:\/|$)/;
const AGENT_RETRY_FUNDING_RE = /^\/api\/agent\/orders\/[^/]+\/retry-funding\/?$/;

const AGENT_NO_STOREFRONT_CACHE_PREFIXES = [
  '/api/agent/withdrawals',
  '/api/agent/tickets',
  '/api/agent/api-key',
  '/api/agent/rotate-key',
  '/api/agent/api-whitelist',
  '/api/agent/mail-test',
  '/api/agent/coupons',
  '/api/agent/orders',
  '/api/agent/members',
  '/api/agent/check-slug',
  '/api/agent/recharge',
  '/api/agent/downline-popup-history',
  '/api/agent/notices/popup-history',
  '/api/agent/my-tiers',
  '/api/agent/downlines',
] as const;

/** 按写请求路径映射最小粒度的边缘缓存失效目标；返回 null 表示该写操作不影响公开商城缓存 */
export function resolveEdgeCacheInvalidationForPath(
  pathname: string,
  tenantAgentId: number | null
): EdgeCacheInvalidationTarget | null {
  if (pathname.startsWith('/api/setup/')) {
    return { scope: 'all' };
  }

  if (pathname.startsWith('/api/admin/')) {
    if (
      ADMIN_NO_STOREFRONT_CACHE_PREFIXES.some((prefix) => pathname.startsWith(prefix)) ||
      ADMIN_DIAGNOSTIC_OR_MAIL_ONLY_RE.test(pathname)
    ) {
      return null;
    }
    const adminAgentMatch = ADMIN_AGENT_DETAIL_RE.exec(pathname);
    if (adminAgentMatch) {
      return { scope: ['bootstrap', 'catalog'], tenantAgentId: Number(adminAgentMatch[1]) };
    }
    if (pathname.startsWith('/api/admin/mail-config')) {
      return { scope: 'bootstrap', tenantAgentId: 0 };
    }
    if (pathname.startsWith('/api/admin/help')) {
      return { scope: 'help' };
    }
    if (
      pathname.startsWith('/api/admin/categories') ||
      pathname.startsWith('/api/admin/category-groups') ||
      pathname.startsWith('/api/admin/groups') ||
      pathname.startsWith('/api/admin/saas-policy') ||
      pathname.startsWith('/api/admin/settings') ||
      (pathname.startsWith('/api/admin/products') && !ADMIN_PRODUCT_CARDS_RE.test(pathname))
    ) {
      return { scope: ['bootstrap', 'catalog'] };
    }
    if (
      pathname.startsWith('/api/admin/products') ||
      pathname.startsWith('/api/admin/cards') ||
      pathname.startsWith('/api/admin/upstreams') ||
      pathname.startsWith('/api/admin/orders') ||
      pathname.startsWith('/api/admin/commerce')
    ) {
      return { scope: 'catalog' };
    }
    if (
      pathname.startsWith('/api/admin/announcements') ||
      pathname.startsWith('/api/admin/payment-plugins') ||
      pathname.startsWith('/api/admin/oauth') ||
      pathname.startsWith('/api/admin/risk/') ||
      pathname.startsWith('/api/admin/domains') ||
      pathname.startsWith('/api/admin/saas-config')
    ) {
      return { scope: 'bootstrap' };
    }
    return { scope: 'all' };
  }

  if (pathname.startsWith('/api/agent/')) {
    if (AGENT_RETRY_FUNDING_RE.test(pathname)) {
      return { scope: 'catalog' };
    }
    if (AGENT_NO_STOREFRONT_CACHE_PREFIXES.some((prefix) => pathname.startsWith(prefix))) {
      return null;
    }
    const scopedTenantId =
      typeof tenantAgentId === 'number' && Number.isFinite(tenantAgentId) && tenantAgentId > 0
        ? tenantAgentId
        : null;
    if (pathname.startsWith('/api/agent/help')) {
      return { scope: 'help', tenantAgentId: scopedTenantId };
    }
    if (
      (pathname.startsWith('/api/agent/private-products') &&
        !AGENT_PRIVATE_PRODUCT_CARDS_RE.test(pathname)) ||
      pathname.startsWith('/api/agent/private-categories')
    ) {
      return { scope: ['bootstrap', 'catalog'], tenantAgentId: scopedTenantId };
    }
    if (
      pathname.startsWith('/api/agent/pricing') ||
      pathname.startsWith('/api/agent/products/') ||
      pathname.startsWith('/api/agent/private-products') ||
      pathname.startsWith('/api/agent/private-cards')
    ) {
      return { scope: 'catalog', tenantAgentId: scopedTenantId };
    }
    if (
      pathname.startsWith('/api/agent/brand') ||
      pathname.startsWith('/api/agent/announcements') ||
      pathname.startsWith('/api/agent/notices/settings') ||
      pathname.startsWith('/api/agent/site-settings') ||
      pathname.startsWith('/api/agent/affiliate-config') ||
      pathname.startsWith('/api/agent/mail-config') ||
      pathname.startsWith('/api/agent/payment-plugins') ||
      pathname.startsWith('/api/agent/oauth') ||
      pathname.startsWith('/api/agent/preferences') ||
      pathname.startsWith('/api/agent/domains')
    ) {
      return { scope: 'bootstrap', tenantAgentId: scopedTenantId };
    }
    return { scope: 'all', tenantAgentId: scopedTenantId };
  }

  if (
    pathname === '/api/orders' ||
    pathname === '/api/v1/reseller/order' ||
    pathname.startsWith('/api/payments/') ||
    pathname.startsWith('/api/webhooks/')
  ) {
    return { scope: 'catalog' };
  }

  return null;
}

function resolveEdgeCacheVersion(namespace: EdgeCacheNamespace, tenantScope: string): string {
  const globalVer = globalEdgeCacheGenerations[namespace];
  const m = /^t_(\d+)$/.exec(tenantScope);
  if (m) {
    const tenantVer =
      tenantEdgeCacheGenerations.get(`${m[1]}:${namespace}`) ?? tenantEvictionFloorVersions[namespace];
    return `${globalVer}-${tenantVer}`;
  }
  return String(globalVer);
}

/** 轻量 64-bit FNV-1a 弱 ETag，零异步开销支持 304 Not Modified */
function computeWeakEtag(body: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5;
  for (let i = 0; i < body.length; i++) {
    const ch = body.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ((ch + i) & 0xffff), 0x01000193);
  }
  return `W/"${(h1 >>> 0).toString(16)}-${(h2 >>> 0).toString(16)}-${body.length.toString(16)}"`;
}

function extractEntityTagOpaqueValues(raw: string): string[] {
  const out: string[] = [];
  const quotedRe = /(?:W\/\s*)?"([^"]*)"/gi;
  for (const match of raw.matchAll(quotedRe)) {
    out.push(`"${match[1]}"`);
  }
  if (out.length > 0) return out;
  return raw
    .split(',')
    .map((part) => part.trim().replace(/^W\/\s*/i, ''))
    .filter(Boolean);
}

function matchesIfNoneMatch(headerValue: string | undefined, etag: string): boolean {
  if (!headerValue) return false;
  const trimmed = headerValue.trim();
  if (trimmed === '*') return true;
  const target = extractEntityTagOpaqueValues(etag)[0] ?? etag.trim().replace(/^W\/\s*/i, '');
  if (!target) return false;
  return extractEntityTagOpaqueValues(trimmed).includes(target);
}

interface WorkersCacheStorage {
  default?: Cache;
}

function hasWorkersDefaultCache(storage: CacheStorage | WorkersCacheStorage): storage is WorkersCacheStorage {
  return typeof storage === 'object' && storage !== null && 'default' in storage;
}

function stripPortFromHost(rawHost: string): string {
  const trimmed = rawHost.trim().toLowerCase();
  if (trimmed.startsWith('[')) {
    const endBracket = trimmed.indexOf(']');
    if (endBracket > 0) return trimmed.slice(0, endBracket + 1);
  }
  return (trimmed.split(':')[0] ?? trimmed).replace(/\.+$/, '');
}

function normalizeCachePathname(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/g, '/');
  if (collapsed.length > 1 && collapsed.endsWith('/')) {
    return collapsed.replace(/\/+$/, '') || '/';
  }
  return collapsed || '/';
}

function buildCanonicalEdgeCacheUrl(
  reqUrl: URL,
  host: string,
  namespace: EdgeCacheNamespace,
  tenantScope: string,
  cacheVersion: string,
  allowedQueryParams?: readonly string[],
  normalizeQueryParam?: (key: string, value: string) => string,
  canonicalPath?: string
): URL {
  const canonicalHost = host || stripPortFromHost(reqUrl.hostname) || 'localhost';
  const targetPathname = normalizeCachePathname(canonicalPath || reqUrl.pathname);
  let cacheUrl: URL;
  try {
    cacheUrl = new URL(`https://${canonicalHost}${targetPathname}`);
  } catch {
    cacheUrl = new URL(reqUrl.origin + targetPathname);
  }
  const pairs: Array<[string, string]> = [];
  const seenPairs = new Set<string>();
  const pushPair = (key: string, val: string) => {
    if (!val) return;
    const dedupKey = `${key}\u0000${val}`;
    if (seenPairs.has(dedupKey)) return;
    seenPairs.add(dedupKey);
    pairs.push([key, val]);
  };
  if (allowedQueryParams) {
    for (const key of allowedQueryParams) {
      const raw = (reqUrl.searchParams.get(key) ?? '').trim();
      const val = raw && normalizeQueryParam ? normalizeQueryParam(key, raw).trim() : raw;
      pushPair(key, val);
    }
  } else {
    for (const [key, rawVal] of reqUrl.searchParams.entries()) {
      if (key === 'nocache' || key.startsWith('_')) continue;
      const trimmed = rawVal.trim();
      const val = trimmed && normalizeQueryParam ? normalizeQueryParam(key, trimmed).trim() : trimmed;
      pushPair(key, val);
    }
  }
  pairs.sort((a, b) => (a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0])));
  for (const [k, v] of pairs) {
    cacheUrl.searchParams.append(k, v);
  }
  cacheUrl.searchParams.set('_h', canonicalHost);
  cacheUrl.searchParams.set('_t', tenantScope);
  cacheUrl.searchParams.set('_ns', namespace);
  cacheUrl.searchParams.set('_v', cacheVersion);
  return cacheUrl;
}

export async function withEdgeCache(
  c: Context,
  ttlSeconds: number,
  compute: () => Promise<unknown>,
  options?: EdgeCacheOptions
): Promise<Response> {
  const reqUrl = new URL(c.req.url);
  const rawHost = (c.req.header('Host') || reqUrl.hostname || '').split(',')[0].trim();
  const host = stripPortFromHost(rawHost);
  const bypassCache = reqUrl.searchParams.get('nocache') === '1';
  const namespace: EdgeCacheNamespace = options?.namespace ?? 'catalog';
  const tenantScope = options?.tenantScope ?? 't_0';
  const ifNoneMatch = c.req.header('If-None-Match');
  const isHead = c.req.method === 'HEAD';

  const initialCacheVersion = resolveEdgeCacheVersion(namespace, tenantScope);
  const cacheUrl = buildCanonicalEdgeCacheUrl(
    reqUrl,
    host,
    namespace,
    tenantScope,
    initialCacheVersion,
    options?.allowedQueryParams,
    options?.normalizeQueryParam,
    options?.canonicalPath
  );
  const cacheKeyStr = cacheUrl.toString();
  const cacheKey = new Request(cacheKeyStr, { method: 'GET' });

  const edgeCache =
    typeof caches !== 'undefined' && hasWorkersDefaultCache(caches) ? caches.default : undefined;

  if (edgeCache && !bypassCache) {
    try {
      const cached = await edgeCache.match(cacheKey);
      if (cached) {
        const cachedEtag = cached.headers.get('ETag') ?? '';
        const hitHeaders = new Headers(cached.headers);
        hitHeaders.set('X-Edge-Cache', 'HIT');
        if (cachedEtag && matchesIfNoneMatch(ifNoneMatch, cachedEtag)) {
          void cached.body?.cancel();
          hitHeaders.delete('Content-Length');
          return new Response(null, { status: 304, headers: hitHeaders });
        }
        if (isHead) {
          void cached.body?.cancel();
          return new Response(null, { status: cached.status, headers: hitHeaders });
        }
        return new Response(cached.body, { status: cached.status, headers: hitHeaders });
      }
    } catch {
      // 本地开发运行时若不支持 Cache API 则直接穿透
    }
  }

  let result: CoalescedPayload;
  let coalesced = false;
  let ownComputePromise: Promise<CoalescedPayload> | null = null;
  const releaseInFlight = () => {
    if (ownComputePromise && inFlightEdgeCacheComputes.get(cacheKeyStr) === ownComputePromise) {
      inFlightEdgeCacheComputes.delete(cacheKeyStr);
    }
  };

  if (!bypassCache) {
    const existing = inFlightEdgeCacheComputes.get(cacheKeyStr);
    if (existing) {
      coalesced = true;
      result = await existing;
    } else {
      const computePromise: Promise<CoalescedPayload> = (async () => {
        const payload = await compute();
        const body = JSON.stringify(payload);
        const etag = computeWeakEtag(body);
        return { body, etag };
      })();
      if (inFlightEdgeCacheComputes.size < MAX_IN_FLIGHT_EDGE_COMPUTES) {
        ownComputePromise = computePromise;
        inFlightEdgeCacheComputes.set(cacheKeyStr, computePromise);
      }
      try {
        result = await computePromise;
      } catch (err) {
        releaseInFlight();
        throw err;
      }
    }
  } else {
    const payload = await compute();
    const body = JSON.stringify(payload);
    result = { body, etag: computeWeakEtag(body) };
  }

  const versionStillCurrent = resolveEdgeCacheVersion(namespace, tenantScope) === initialCacheVersion;
  const cacheable = !bypassCache && versionStillCurrent;
  const swrSeconds = Math.min(60, Math.max(15, ttlSeconds * 2));
  const headers = new Headers({
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': cacheable
      ? `public, max-age=0, must-revalidate, s-maxage=${ttlSeconds}, stale-while-revalidate=${swrSeconds}`
      : 'no-store',
    ETag: result.etag,
    Vary: 'Host, Accept-Encoding',
    'X-Edge-Cache': !versionStillCurrent ? 'STALE-BYPASS' : coalesced ? 'COALESCED' : 'MISS',
  });

  const response = new Response(result.body, { status: 200, headers });

  if (edgeCache && cacheable && !coalesced) {
    const putPromise = edgeCache
      .put(cacheKey, response.clone())
      .catch((err) => {
        console.warn('Edge cache write skipped:', err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        releaseInFlight();
      });
    try {
      c.executionCtx.waitUntil(putPromise);
    } catch {
      await putPromise;
    }
  } else {
    releaseInFlight();
  }

  if (cacheable && matchesIfNoneMatch(ifNoneMatch, result.etag)) {
    const notModifiedHeaders = new Headers(headers);
    notModifiedHeaders.delete('Content-Length');
    return new Response(null, { status: 304, headers: notModifiedHeaders });
  }
  if (isHead) {
    return new Response(null, { status: 200, headers });
  }

  return response;
}
