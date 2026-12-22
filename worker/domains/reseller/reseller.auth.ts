import type { Env } from '../../env';
import { decryptSecret, sha256Hex, timingSafeEqual } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { getClientIp, normalizeClientIpLiteral } from '../../infra/security';
import { isIpBlacklistedRepo } from '../risk/risk.repo';
import {
  type ActiveResellerAgent,
  claimResellerNonceReplayRepo,
  findActiveResellerByApiKey,
  findActiveResellerBySlug,
} from './reseller.repo';

export type ResellerAuthResult = { agent: ActiveResellerAgent } | { error: string; status: 401 | 403 };

const BEARER_RE = /^\s*Bearer\s+(.+?)\s*$/i;
const UNIX_SECONDS_RE = /^\d{9,12}$/;
const NONCE_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const RESELLER_SIG_WINDOW_SEC = 300;
const MAX_NONCE_CACHE_SIZE = 8000;

const resellerNonceCache = new Map<string, number>();

function pruneResellerNonces(nowMs: number): void {
  if (resellerNonceCache.size < 2048) return;
  for (const [key, expiresAt] of resellerNonceCache.entries()) {
    if (expiresAt <= nowMs) resellerNonceCache.delete(key);
  }
  while (resellerNonceCache.size >= MAX_NONCE_CACHE_SIZE) {
    const oldest = resellerNonceCache.keys().next().value;
    if (oldest === undefined) break;
    resellerNonceCache.delete(oldest);
  }
}

/** 仅用于测试间清理 B2B OpenAPI 防重放 Nonce 缓存 */
export function resetResellerNonceCacheForTest(): void {
  resellerNonceCache.clear();
}

/**
 * 计算 Reseller OpenAPI 请求的 HMAC-SHA256 签名（hex）：
 * 签名原文 = `${timestamp}.${nonce}.${METHOD}.${pathnameWithQuery}.${sha256Hex(rawBody)}`
 */
export async function computeResellerHmacHex(params: {
  apiKey: string;
  timestamp: string;
  nonce: string;
  method: string;
  pathWithQuery: string;
  rawBody?: string;
}): Promise<string> {
  const bodyHash = await sha256Hex(params.rawBody ?? '');
  const canonical = `${params.timestamp}.${params.nonce}.${params.method.toUpperCase()}.${params.pathWithQuery}.${bodyHash}`;
  const enc = new TextEncoder();
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    enc.encode(params.apiKey),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', cryptoKey, enc.encode(canonical));
  return Array.from(new Uint8Array(sig), (b) => b.toString(16).padStart(2, '0')).join('');
}

function checkResellerIpWhitelist(
  req: Request,
  env: Env,
  agent: ActiveResellerAgent
): ResellerAuthResult | null {
  const rawWl = agent.apiIpWhitelist.trim();
  if (!rawWl) return null;
  const allowed = new Set<string>();
  for (const token of rawWl.split(/[\r\n,;]+/)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const normalized = normalizeClientIpLiteral(trimmed) ?? trimmed.toLowerCase();
    allowed.add(normalized);
  }
  if (allowed.size === 0) return null;
  const callerIp = getClientIp(req, env);
  if (!allowed.has(callerIp)) {
    return {
      error: `IP_NOT_IN_WHITELIST: 请求 IP (${callerIp}) 不在对接白名单中`,
      status: 403,
    };
  }
  return null;
}

/**
 * B2B 批采 OpenAPI 统一鉴权：
 * 1) 严禁 URL ?api_key= 明文传参；支持 RFC 9110 大小写无关 Bearer / X-API-Key；
 * 2) 支持零明文传输 HMAC-SHA256 签名鉴权（X-Reseller-Agent + X-Reseller-Timestamp + X-Reseller-Nonce + X-Reseller-Signature），
 *    只要携带任一签名头即强制执行 Fail-Closed 完整验签、±300s 时间窗与 Nonce 防重放校验；
 * 3) 对 IPv4 / IPv4-mapped IPv6 / RFC 5952 IPv6 执行规范化白名单比对。
 */
export async function authenticateResellerKey(
  req: Request,
  env: Env,
  rawBody = ''
): Promise<ResellerAuthResult> {
  const url = new URL(req.url);
  if (url.searchParams.has('api_key')) {
    return {
      error:
        'Passing API key via URL query (?api_key=) is disabled; use Authorization: Bearer or X-API-Key header',
      status: 401,
    };
  }

  const authHeader = req.headers.get('Authorization') || '';
  const bearerMatch = BEARER_RE.exec(authHeader);
  const headerApiKey = (req.headers.get('X-API-Key') || '').trim();
  const providedApiKey = bearerMatch?.[1]?.trim() || headerApiKey;

  const sigHeaderRaw = (req.headers.get('X-Reseller-Signature') || '').trim();
  const tsHeader = (req.headers.get('X-Reseller-Timestamp') || '').trim();
  const nonceHeader = (req.headers.get('X-Reseller-Nonce') || '').trim();
  const agentSlugHeader = (req.headers.get('X-Reseller-Agent') || '').trim().toLowerCase();

  const usesSignatureAuth = Boolean(sigHeaderRaw || tsHeader || nonceHeader || agentSlugHeader);
  const db = createDb(env.DB);

  if (usesSignatureAuth) {
    if (!sigHeaderRaw || !tsHeader || !nonceHeader) {
      return {
        error:
          'Incomplete reseller signature headers: X-Reseller-Timestamp, X-Reseller-Nonce, and X-Reseller-Signature are all required',
        status: 401,
      };
    }
    if (!UNIX_SECONDS_RE.test(tsHeader)) {
      return { error: 'Invalid X-Reseller-Timestamp format', status: 401 };
    }
    const tsSec = Number(tsHeader);
    const nowMs = Date.now();
    const nowSec = Math.floor(nowMs / 1000);
    if (!Number.isSafeInteger(tsSec) || Math.abs(nowSec - tsSec) > RESELLER_SIG_WINDOW_SEC) {
      return { error: 'Reseller signature timestamp expired', status: 401 };
    }
    if (!NONCE_RE.test(nonceHeader)) {
      return { error: 'Invalid X-Reseller-Nonce format (8-128 alphanumeric/._:- characters)', status: 401 };
    }
    const cleanSig = sigHeaderRaw
      .replace(/^sha256=/i, '')
      .trim()
      .toLowerCase();
    if (!SHA256_HEX_RE.test(cleanSig)) {
      return { error: 'Invalid X-Reseller-Signature hex format', status: 401 };
    }

    let agent: ActiveResellerAgent | null = null;
    let signingSecret = '';

    if (providedApiKey) {
      agent = await findActiveResellerByApiKey(db, providedApiKey);
      if (!agent) return { error: 'Invalid or suspended reseller API key', status: 401 };
      if (agentSlugHeader && agent.slug.toLowerCase() !== agentSlugHeader) {
        return { error: 'X-Reseller-Agent does not match API key owner', status: 401 };
      }
      signingSecret = providedApiKey;
    } else if (agentSlugHeader) {
      agent = await findActiveResellerBySlug(db, agentSlugHeader);
      if (!agent?.apiKeyEnc) {
        return { error: 'Invalid or suspended reseller agent', status: 401 };
      }
      signingSecret = await decryptSecret(env, agent.apiKeyEnc).catch(() => '');
      if (!signingSecret) {
        return { error: 'Invalid or suspended reseller API key', status: 401 };
      }
    } else {
      return {
        error: 'Signed reseller request requires X-Reseller-Agent or X-API-Key / Bearer header',
        status: 401,
      };
    }

    const expectedSig = await computeResellerHmacHex({
      apiKey: signingSecret,
      timestamp: tsHeader,
      nonce: nonceHeader,
      method: req.method,
      pathWithQuery: `${url.pathname}${url.search}`,
      rawBody,
    });
    if (!timingSafeEqual(expectedSig.toLowerCase(), cleanSig)) {
      return { error: 'Reseller HMAC signature verification failed', status: 401 };
    }

    if (await isIpBlacklistedRepo(db, getClientIp(req, env))) {
      return { error: 'IP_BLACKLISTED: 当前请求 IP 已被列入平台安全黑名单', status: 403 };
    }
    const ipDeny = checkResellerIpWhitelist(req, env, agent);
    if (ipDeny) return ipDeny;

    pruneResellerNonces(nowMs);
    const replayKey = `${agent.id}:${nonceHeader}`;
    const existingExpiry = resellerNonceCache.get(replayKey) ?? 0;
    if (existingExpiry > nowMs) {
      return { error: 'Reseller request replay detected (duplicate X-Reseller-Nonce)', status: 401 };
    }
    const replayExpiresAtSec = nowSec + RESELLER_SIG_WINDOW_SEC + 30;
    const claimedDurable = await claimResellerNonceReplayRepo(db, replayKey, nowSec, replayExpiresAtSec);
    if (!claimedDurable) {
      resellerNonceCache.set(replayKey, replayExpiresAtSec * 1000);
      return { error: 'Reseller request replay detected (duplicate X-Reseller-Nonce)', status: 401 };
    }
    resellerNonceCache.set(replayKey, replayExpiresAtSec * 1000);
    return { agent };
  }

  if (!providedApiKey) {
    return { error: 'Invalid or missing reseller API key', status: 401 };
  }
  const agent = await findActiveResellerByApiKey(db, providedApiKey);
  if (!agent) return { error: 'Invalid or suspended reseller API key', status: 401 };

  if (await isIpBlacklistedRepo(db, getClientIp(req, env))) {
    return { error: 'IP_BLACKLISTED: 当前请求 IP 已被列入平台安全黑名单', status: 403 };
  }
  const ipDeny = checkResellerIpWhitelist(req, env, agent);
  if (ipDeny) return ipDeny;
  return { agent };
}
