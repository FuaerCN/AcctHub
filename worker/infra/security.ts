import type { MiddlewareHandler } from 'hono';
import type { Env } from '../env';
import { sha256Hex } from './crypto';
import { isRedirectStatus, parseIpv6Groups } from './http';

// =========================================================================
// 1. 分层滑动窗口限流器（按 IP / API Key 维度防护，超限返回 HTTP 429）
//    边界说明：当前使用 Worker 单 Isolate 内存桶限流（单实例突发与防刷有效，跨边缘节点不共享）；
//    生产环境高频接口（/api/auth/*、/api/payments/*、/api/orders/lookup）应叠加 Cloudflare WAF Rate Limiting Rules。
// =========================================================================
interface RateRule {
  name: string;
  limit: number;
  windowMs: number;
  byApiKey?: boolean;
  ipFallbackLimit?: number;
}

interface BucketEntry {
  count: number;
  resetAt: number;
}

const buckets = new Map<string, BucketEntry>();
const MAX_RATE_BUCKETS = 5000;
let lastPruneAt = 0;

function pruneExpiredBuckets(now: number) {
  if (now - lastPruneAt < 30_000 && buckets.size < 2000) return;
  lastPruneAt = now;
  for (const [k, v] of buckets.entries()) {
    if (v.resetAt <= now) buckets.delete(k);
  }
  // 若清理过期项后仍超过容量上限，按插入顺序淘汰最旧桶，防止随机伪造 IP 耗尽 Worker 内存
  if (buckets.size >= MAX_RATE_BUCKETS) {
    const overflow = buckets.size - MAX_RATE_BUCKETS + 500;
    let removed = 0;
    for (const k of buckets.keys()) {
      buckets.delete(k);
      removed++;
      if (removed >= overflow) break;
    }
  }
}

/** 仅在单元测试间重置内存限流桶 */
export function resetRateLimitBucketsForTest(): void {
  buckets.clear();
  lastPruneAt = 0;
}

/** 校验并归一化 IPv4 / IPv6 字面量（自动将 ::ffff:x.x.x.x 折叠为标准 IPv4，拒绝伪造超长或畸形文本） */
export function normalizeClientIpLiteral(raw: string | null | undefined): string | null {
  const trimmed = String(raw || '')
    .trim()
    .replace(/^\[|\]$/g, '')
    .split('%')[0]
    ?.trim()
    .toLowerCase();
  if (!trimmed || trimmed.length > 64) return null;

  const mappedPrefix = '::ffff:';
  const candidate = trimmed.startsWith(mappedPrefix) ? trimmed.slice(mappedPrefix.length) : trimmed;
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(candidate);
  if (ipv4Match) {
    const octets = [Number(ipv4Match[1]), Number(ipv4Match[2]), Number(ipv4Match[3]), Number(ipv4Match[4])];
    if (octets.every((n) => n >= 0 && n <= 255)) {
      return octets.join('.');
    }
    return null;
  }

  const ipv6 = parseIpv6Groups(trimmed);
  if (!ipv6) return null;
  if (ipv6.slice(0, 5).every((g) => g === 0) && ipv6[5] === 0xffff) {
    const a = ((ipv6[6] ?? 0) >> 8) & 0xff;
    const b = (ipv6[6] ?? 0) & 0xff;
    const c = ((ipv6[7] ?? 0) >> 8) & 0xff;
    const d = (ipv6[7] ?? 0) & 0xff;
    return `${a}.${b}.${c}.${d}`;
  }
  return formatCanonicalIpv6(ipv6);
}

/** 按 RFC 5952 将 8 组 16-bit IPv6 归一化为唯一标准压缩字面量，消除多等价写法绕过限流与白名单 */
function formatCanonicalIpv6(groups: number[]): string {
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if ((groups[i] ?? 0) === 0) {
      if (curStart === -1) curStart = i;
      curLen += 1;
      if (curLen >= 2 && curLen > bestLen) {
        bestStart = curStart;
        bestLen = curLen;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestStart === -1) {
    return groups.map((g) => (g ?? 0).toString(16)).join(':');
  }
  const left = groups
    .slice(0, bestStart)
    .map((g) => (g ?? 0).toString(16))
    .join(':');
  const right = groups
    .slice(bestStart + bestLen)
    .map((g) => (g ?? 0).toString(16))
    .join(':');
  return `${left}::${right}`;
}

function canTrustForwardedForHeader(env?: Pick<Env, 'APP_ENV'>): boolean {
  if (typeof __ACCTHUB_SANDBOX__ !== 'undefined' && !__ACCTHUB_SANDBOX__) return false;
  const appEnv = env?.APP_ENV?.trim().toLowerCase();
  return appEnv !== 'production' && appEnv !== 'staging';
}

/** 提取客户端真实 IP（生产/预发环境严格仅信任 Cloudflare 边缘注入的 CF-Connecting-IP，阻断 X-Forwarded-For 伪造绕过） */
export function getClientIp(req: Request, env?: Pick<Env, 'APP_ENV'>): string {
  const cfIp = normalizeClientIpLiteral(req.headers.get('CF-Connecting-IP'));
  if (cfIp) return cfIp;
  if (canTrustForwardedForHeader(env)) {
    const firstXff = req.headers.get('X-Forwarded-For')?.split(',')[0];
    const xffIp = normalizeClientIpLiteral(firstXff);
    if (xffIp) return xffIp;
  }
  return '127.0.0.1';
}

function resolveRateRule(method: string, path: string): RateRule | null {
  if (method === 'OPTIONS' || path === '/api/health') return null;

  if (method === 'POST' && path === '/api/setup/initialize') {
    return { name: 'setup_init', limit: 10, windowMs: 60_000 };
  }
  if (method === 'POST' && path === '/api/auth/login') {
    return { name: 'auth_login', limit: 12, windowMs: 60_000 };
  }
  if (method === 'POST' && path === '/api/auth/register') {
    return { name: 'auth_register', limit: 12, windowMs: 60_000 };
  }
  if (method === 'POST' && path === '/api/auth/forgot-password') {
    return { name: 'auth_forgot_password', limit: 10, windowMs: 60_000 };
  }
  if (method === 'POST' && path === '/api/auth/reset-password') {
    return { name: 'auth_reset_password', limit: 10, windowMs: 60_000 };
  }
  if (method === 'POST' && path === '/api/auth/sso/exchange') {
    return { name: 'auth_sso_exchange', limit: 10, windowMs: 60_000 };
  }
  if (method === 'POST' && path === '/api/orders') {
    return { name: 'order_write', limit: 15, windowMs: 60_000, ipFallbackLimit: 60 };
  }
  if (method === 'POST' && path === '/api/v1/reseller/order') {
    return {
      name: 'reseller_order_write',
      limit: 30,
      windowMs: 60_000,
      byApiKey: true,
      ipFallbackLimit: 60,
    };
  }
  if (method === 'POST' && path === '/api/account/redeem-cdk') {
    return {
      name: 'account_redeem_cdk',
      limit: 12,
      windowMs: 60_000,
      byApiKey: true,
      ipFallbackLimit: 24,
    };
  }
  if (method === 'POST' && path === '/api/account/recharge/intent') {
    return {
      name: 'account_recharge_intent',
      limit: 15,
      windowMs: 60_000,
      byApiKey: true,
      ipFallbackLimit: 30,
    };
  }
  if (method === 'POST' && path === '/api/agent/withdrawals') {
    return {
      name: 'agent_withdrawal_write',
      limit: 12,
      windowMs: 60_000,
      byApiKey: true,
      ipFallbackLimit: 24,
    };
  }
  if (method === 'POST' && (path === '/api/orders/lookup' || path === '/api/orders/recover')) {
    return { name: 'order_lookup', limit: 20, windowMs: 60_000 };
  }
  if (path.startsWith('/api/payments/webhook/')) {
    return { name: 'payment_webhook', limit: 600, windowMs: 60_000 };
  }
  if (method === 'POST' && /^\/api\/payments\/intents\/[^/]+\/check$/.test(path)) {
    return { name: 'payment_check', limit: 10, windowMs: 60_000 };
  }
  if (method === 'GET' && path.startsWith('/api/payments/intents/')) {
    return { name: 'payment_poll', limit: 60, windowMs: 60_000 };
  }
  if (method === 'POST' && path === '/api/storefront/concierge/match') {
    return { name: 'concierge', limit: 20, windowMs: 60_000 };
  }
  if (path.startsWith('/api/v1/reseller/')) {
    return { name: 'reseller_read', limit: 60, windowMs: 60_000, byApiKey: true, ipFallbackLimit: 240 };
  }
  if (path.startsWith('/api/storefront/')) {
    return { name: 'public_read', limit: 180, windowMs: 60_000 };
  }
  if (method === 'POST' && path.startsWith('/api/admin/2fa/')) {
    return { name: 'admin_2fa', limit: 10, windowMs: 60_000, byApiKey: true, ipFallbackLimit: 20 };
  }
  if (path.startsWith('/api/admin/')) {
    return { name: 'admin_api', limit: 300, windowMs: 60_000, byApiKey: true, ipFallbackLimit: 600 };
  }
  if (
    method === 'GET' &&
    (path === '/api/auth/me' || path.startsWith('/api/account/') || path.startsWith('/api/agent/'))
  ) {
    return { name: 'portal_read', limit: 240, windowMs: 60_000, byApiKey: true, ipFallbackLimit: 480 };
  }
  return { name: 'api_default', limit: 120, windowMs: 60_000 };
}

const BEARER_HEADER_RE = /^\s*Bearer\s+(.+?)\s*$/i;

async function extractKeyDigest(req: Request): Promise<string> {
  const auth = req.headers.get('Authorization') || '';
  const bearerMatch = BEARER_HEADER_RE.exec(auth);
  if (bearerMatch?.[1]) {
    return (await sha256Hex(bearerMatch[1])).slice(0, 16);
  }
  const apiKey = (req.headers.get('X-API-Key') || '').trim();
  if (apiKey) return (await sha256Hex(apiKey)).slice(0, 16);
  const resellerSlug = (req.headers.get('X-Reseller-Agent') || '').trim().toLowerCase();
  if (resellerSlug) return (await sha256Hex(`agent:${resellerSlug}`)).slice(0, 16);
  return 'anon';
}

function hitRateBucket(bucketKey: string, now: number, windowMs: number): BucketEntry {
  let entry = buckets.get(bucketKey);
  if (!entry || entry.resetAt <= now) {
    entry = { count: 0, resetAt: now + windowMs };
    buckets.set(bucketKey, entry);
  }
  entry.count += 1;
  return entry;
}

/** 创建全站分层滑动窗口限流中间件 */
export function createRateLimitMiddleware(): MiddlewareHandler<{ Bindings: Env }> {
  return async (c, next) => {
    const path = new URL(c.req.url).pathname;
    const rule = resolveRateRule(c.req.method, path);
    if (!rule) {
      await next();
      return;
    }

    const now = Date.now();
    pruneExpiredBuckets(now);

    const ip = getClientIp(c.req.raw, c.env);
    const keyPart = rule.byApiKey ? `:${await extractKeyDigest(c.req.raw)}` : '';
    const bucketKey = `${rule.name}:${ip}${keyPart}`;

    // 按 API Key 细分时叠加同 IP 兜底总桶，防止攻击者伪造随机凭证绕过限流与驱逐内存桶
    let ipEntry: BucketEntry | null = null;
    if (rule.byApiKey) {
      ipEntry = hitRateBucket(`${rule.name}:ip:${ip}`, now, rule.windowMs);
    }

    const entry = hitRateBucket(bucketKey, now, rule.windowMs);
    const ipCap = rule.ipFallbackLimit ?? rule.limit * 4;
    const ipExceeded = Boolean(ipEntry && ipEntry.count > ipCap);
    const keyExceeded = entry.count > rule.limit;

    const remaining = Math.max(0, rule.limit - entry.count);
    const activeResetAt = ipExceeded && ipEntry ? ipEntry.resetAt : entry.resetAt;
    const retryAfterSec = Math.max(1, Math.ceil((activeResetAt - now) / 1000));

    c.header('X-RateLimit-Policy', `${rule.name};w=${Math.round(rule.windowMs / 1000)}`);
    c.header('X-RateLimit-Limit', String(rule.limit));
    c.header('X-RateLimit-Remaining', String(ipExceeded ? 0 : remaining));
    c.header('X-RateLimit-Reset', String(Math.ceil(activeResetAt / 1000)));

    if (ipExceeded || keyExceeded) {
      c.header('Retry-After', String(retryAfterSec));
      return c.json(
        {
          error: `请求过于频繁（已触发 ${rule.name} 频率限制），请 ${retryAfterSec} 秒后再试`,
          code: 'RATE_LIMITED',
          retry_after_seconds: retryAfterSec,
        },
        429
      );
    }

    await next();
  };
}

// =========================================================================
// 2. Cloudflare Turnstile 服务端人机校验（Fail-Closed）
// =========================================================================
export async function verifyTurnstileIfConfigured(
  req: Request,
  env: Env,
  expectedAction: string,
  bodyToken?: unknown
): Promise<{ ok: true; enforced: boolean } | { ok: false; status: 403; error: string }> {
  const secret = (env.TURNSTILE_SECRET || '').trim();
  if (!secret) {
    return { ok: true, enforced: false };
  }

  const headerToken = req.headers.get('X-Turnstile-Token') || req.headers.get('cf-turnstile-response');
  const token =
    typeof bodyToken === 'string' && bodyToken.trim() ? bodyToken.trim() : (headerToken || '').trim();

  if (!token || token.length > 2048) {
    return { ok: false, status: 403, error: '人机验证校验失败：缺少有效的 Turnstile 凭证' };
  }

  const expectedHostnames = new Set(
    (env.TURNSTILE_HOSTNAMES || '')
      .split(',')
      .map((h) => h.trim().toLowerCase())
      .filter(Boolean)
  );

  let result: { success?: boolean; action?: string; hostname?: string; 'error-codes'?: string[] };
  try {
    const resp = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      redirect: 'manual',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal: AbortSignal.timeout(10_000),
      body: new URLSearchParams({
        secret,
        response: token,
        remoteip: getClientIp(req, env),
      }),
    });
    if (isRedirectStatus(resp.status) || !resp.ok) throw new Error(`siteverify HTTP ${resp.status}`);
    result = (await resp.json()) as typeof result;
  } catch {
    return { ok: false, status: 403, error: '人机验证服务暂不可用，请刷新重试' };
  }

  const hostnameValid =
    expectedHostnames.size === 0 ||
    (typeof result.hostname === 'string' && expectedHostnames.has(result.hostname.toLowerCase()));
  const actionValid = !expectedAction || result.action === expectedAction;

  if (!result.success || !actionValid || !hostnameValid) {
    return { ok: false, status: 403, error: '人机验证未通过，请重新完成安全校验' };
  }

  return { ok: true, enforced: true };
}

// =========================================================================
// 3. Cloudflare Edge Cache API 辅助（实现已拆至 edge-cache.ts）
// =========================================================================
export {
  bumpEdgeCacheVersion,
  EDGE_CACHE_SKIP_INVALIDATION_HEADER,
  type EdgeCacheInvalidationTarget,
  type EdgeCacheNamespace,
  type EdgeCacheOptions,
  resetEdgeCacheInFlightForTest,
  resolveEdgeCacheInvalidationForPath,
  withEdgeCache,
} from './edge-cache';
