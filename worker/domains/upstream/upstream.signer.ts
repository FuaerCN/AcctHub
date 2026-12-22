import { roundUpCurrency } from '@shared/domain/money';
import type { Env } from '../../env';
import {
  decryptSecret,
  encryptSecret,
  generateRandomCode,
  hmacSha256Hex,
  maskSecret,
  md5Hex,
} from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { assertSafeOutboundUrl, isRedirectStatus } from '../../infra/http';
import { findLowestPlatformAgentTierRepo } from './upstream.repo';
import type {
  DecryptedSourceSecrets,
  PricingRulesConfig,
  ResponseMappingConfig,
  UpstreamSourceRow,
} from './upstream.types';

export function buildSortedSignString(
  params: Record<string, unknown>,
  secretKey: string,
  keyParam = 'key'
): string {
  const entries = Object.entries(params)
    .filter(
      ([k, v]) => k !== 'sign' && k !== 'signature' && v !== undefined && v !== null && String(v) !== ''
    )
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const qs = entries
    .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : String(v)}`)
    .join('&');
  return secretKey ? `${qs}${qs ? '&' : ''}${keyParam}=${secretKey}` : qs;
}

export async function signUpstreamParams(
  authMode: string,
  params: Record<string, unknown>,
  secret: string
): Promise<string> {
  if (authMode === 'hmac_sha256') {
    const base = buildSortedSignString(params, '', 'key');
    return hmacSha256Hex(secret, base);
  }
  const base = buildSortedSignString(params, secret, 'key');
  return md5Hex(base);
}

export async function decryptSourceSecrets(
  env: Env,
  source: UpstreamSourceRow
): Promise<DecryptedSourceSecrets> {
  const apiKey = source.api_key_enc
    ? await decryptSecret(env, source.api_key_enc)
    : String(source.api_key || '');
  const apiSecret = source.api_secret_enc ? await decryptSecret(env, source.api_secret_enc) : '';
  const webhookSecret = source.webhook_secret_enc ? await decryptSecret(env, source.webhook_secret_enc) : '';
  const proxyRelayToken = source.proxy_relay_token_enc
    ? await decryptSecret(env, source.proxy_relay_token_enc)
    : '';
  return { apiKey, apiSecret, webhookSecret, proxyRelayToken };
}

export async function encryptOptionalSecret(env: Env, plaintext?: string | null): Promise<string | null> {
  if (plaintext === undefined) return null;
  const trimmed = String(plaintext || '').trim();
  if (!trimmed) return '';
  return encryptSecret(env, trimmed);
}

export async function sanitizeUpstreamSourceForAdmin<T extends UpstreamSourceRow>(env: Env, raw: T) {
  const sec = await decryptSourceSecrets(env, raw);
  const {
    api_key: _dropLegacy,
    api_key_enc: _dropKey,
    api_secret_enc: _dropSecret,
    webhook_secret_enc: _dropWh,
    proxy_relay_token_enc: _dropRelay,
    ...rest
  } = raw;
  void _dropLegacy;
  void _dropKey;
  void _dropSecret;
  void _dropWh;
  void _dropRelay;

  return {
    ...rest,
    has_api_key: Boolean(sec.apiKey),
    api_key_masked: maskSecret(sec.apiKey),
    has_api_secret: Boolean(sec.apiSecret),
    api_secret_masked: maskSecret(sec.apiSecret),
    has_webhook_secret: Boolean(sec.webhookSecret),
    webhook_secret_masked: maskSecret(sec.webhookSecret),
    has_proxy_relay_token: Boolean(sec.proxyRelayToken),
    field_mapping: safeParseJson<Record<string, unknown>>(String(raw.field_mapping_json || '{}'), {}),
    filter_rules: safeParseJson<Record<string, unknown>>(String(raw.filter_rules_json || '{}'), {}),
    pricing_rules: safeParseJson<Record<string, unknown>>(String(raw.pricing_rules_json || '{}'), {}),
    order_template: safeParseJson<Record<string, unknown>>(String(raw.order_template_json || '{}'), {}),
    response_mapping: safeParseJson<Record<string, unknown>>(String(raw.response_mapping_json || '{}'), {}),
  };
}

export function safeParseJson<T>(raw: string, fallback: T): T {
  try {
    return JSON.parse(raw || '') as T;
  } catch {
    return fallback;
  }
}

const FORBIDDEN_PATH_SEGMENTS = new Set(['__proto__', 'constructor', 'prototype']);

export function getByPath(obj: unknown, path?: string): unknown {
  if (!path || !obj || typeof obj !== 'object') return obj;
  let cur: unknown = obj;
  for (const seg of path.split('.').filter(Boolean)) {
    if (FORBIDDEN_PATH_SEGMENTS.has(seg)) return undefined;
    if (cur && typeof cur === 'object' && Object.hasOwn(cur as Record<string, unknown>, seg)) {
      cur = (cur as Record<string, unknown>)[seg];
    } else {
      return undefined;
    }
  }
  return cur;
}

const UPSTREAM_SUCCESS_CODES = new Set<string | number>([200, 0, '200', '0', 1, '1', 202, '202']);
const DEFAULT_UPSTREAM_PENDING_STATUSES = [
  'pending',
  'upstream_pending',
  'processing',
  'waiting',
  'queued',
  'accepted',
] as const;

/** 统一判定上游响应状态是否属于在途态（同源透传 respMap.pending_values，严防自定义在途态在查单或回调中被误判出卡） */
export function isUpstreamPendingStatus(
  rawStatus: string,
  respMap: ResponseMappingConfig,
  opts?: { includePaid?: boolean }
): boolean {
  const normalized = rawStatus.trim().toLowerCase();
  if (!normalized) return false;
  if ((DEFAULT_UPSTREAM_PENDING_STATUSES as readonly string[]).includes(normalized)) return true;
  if (opts?.includePaid && normalized === 'paid') return true;
  return (respMap.pending_values || []).some((v) => String(v).trim().toLowerCase() === normalized);
}

/** 校验上游响应业务码（respMap.success_path / 顶层 code），命中业务错误时返回错误文案 */
export function evaluateUpstreamBusinessError(
  rawObj: Record<string, unknown>,
  respMap: ResponseMappingConfig
): string | null {
  if (respMap.success_path) {
    const sv = String(getByPath(rawObj, respMap.success_path) ?? '').toLowerCase();
    const okVals = (respMap.success_values || ['200', '0', '1', 'true', 'ok', 'success']).map((v) =>
      String(v).toLowerCase()
    );
    if (!okVals.includes(sv)) {
      return String(
        (respMap.error_path ? getByPath(rawObj, respMap.error_path) : undefined) ??
          getByPath(rawObj, 'msg') ??
          getByPath(rawObj, 'message') ??
          getByPath(rawObj, 'error') ??
          `上游业务返回失败 (${String(sv)})`
      );
    }
    return null;
  }
  if (rawObj.code !== undefined && !UPSTREAM_SUCCESS_CODES.has(rawObj.code as string | number)) {
    return String(
      (respMap.error_path ? getByPath(rawObj, respMap.error_path) : undefined) ??
        rawObj.msg ??
        rawObj.message ??
        rawObj.error ??
        `上游业务拒绝 code=${String(rawObj.code)}`
    );
  }
  return null;
}

/** 按优先级提取首个非空字符串或数值字段，防止上游 JSON 中顶层空串 "" 遮蔽嵌套 data.* 真实字段 */
export function firstNonEmptyString(...values: unknown[]): string {
  for (const val of values) {
    if (typeof val === 'string') {
      const trimmed = val.trim();
      if (trimmed) return trimmed;
    } else if (typeof val === 'number' && Number.isFinite(val)) {
      return String(val);
    }
  }
  return '';
}

function parseStrictCurrencyCandidate(val: unknown): number | null {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? Number(val.toFixed(2)) : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Number(parsed.toFixed(2)) : null;
  }
  return null;
}

/** 按优先级提取首个合法非负金额（跳过 null / "" / boolean / 对象，阻断 Number(null)===0 误清零余额缓存） */
export function firstNonNegativeCurrencyValue(...values: unknown[]): number | null {
  for (const val of values) {
    const parsed = parseStrictCurrencyCandidate(val);
    if (parsed !== null && parsed >= 0) return parsed;
  }
  return null;
}

/** 按优先级提取首个合法正数金额（跳过顶层空串 "" 或 0，防止遮蔽嵌套 data.cost / data.amount 真实扣费） */
export function firstPositiveCurrencyValue(...values: unknown[]): number | null {
  for (const val of values) {
    const parsed = parseStrictCurrencyCandidate(val);
    if (parsed !== null && parsed > 0) return parsed;
  }
  return null;
}

export function calculateLocalSellPrice(
  costPrice: number,
  rules: PricingRulesConfig,
  minSafeFloor = 0
): number {
  const pct = Number(rules.markup_percent ?? 20);
  const fixed = Number(rules.markup_fixed ?? 0);
  let sell = costPrice * (1 + pct / 100) + fixed;
  if (rules.rounding === 'integer') {
    sell = Math.ceil(sell);
  } else if (rules.rounding === 'point9') {
    sell = Math.floor(sell) + 0.9;
    if (sell < costPrice) sell = Math.ceil(costPrice) + 0.9;
  }
  sell = Math.max(costPrice, sell);
  if (minSafeFloor > 0 && sell < minSafeFloor) {
    sell =
      rules.rounding === 'integer'
        ? Math.ceil(minSafeFloor)
        : rules.rounding === 'point9'
          ? Math.ceil(minSafeFloor) - 0.1 >= minSafeFloor
            ? Math.ceil(minSafeFloor) - 0.1
            : Math.ceil(minSafeFloor) + 0.9
          : roundUpCurrency(minSafeFloor);
  }
  return Number(sell.toFixed(2));
}

export async function getLowestPlatformAgentDiscount(
  env: Env
): Promise<{ name: string; discount_rate: number }> {
  const row = await findLowestPlatformAgentTierRepo(createDb(env.DB));
  if (!row || Number(row.discountRate) <= 0) {
    return { name: 'V4 战略合伙人', discount_rate: 0.72 };
  }
  return { name: String(row.name), discount_rate: Number(row.discountRate) };
}

export function inferIconFromTitle(title: string): string {
  const lower = title.toLowerCase();
  if (lower.includes('claude')) return 'claude';
  if (lower.includes('gpt') || lower.includes('openai')) return 'openai';
  if (lower.includes('gemini') || lower.includes('google')) return 'gemini';
  if (lower.includes('cursor')) return 'cursor';
  if (lower.includes('midjourney')) return 'midjourney';
  if (lower.includes('grok')) return 'grok';
  if (lower.includes('perplexity')) return 'perplexity';
  if (lower.includes('netflix')) return 'netflix';
  if (lower.includes('spotify')) return 'spotify';
  if (lower.includes('youtube')) return 'youtube';
  if (lower.includes('gmail')) return 'gmail';
  if (lower.includes('api') || lower.includes('token')) return 'cpu';
  return 'puzzle';
}

export function resolveSiblingUrl(baseUrl: string, explicitUrl: string, fallbackPath: string): string {
  if (explicitUrl?.trim()) return explicitUrl.trim();
  if (!baseUrl) return '';
  try {
    const u = new URL(baseUrl);
    return `${u.origin}${fallbackPath}`;
  } catch {
    return baseUrl;
  }
}

export function interpolateTemplate(tpl: unknown, vars: Record<string, string | number>): unknown {
  if (typeof tpl === 'string') {
    const exactMatch = tpl.match(/^\{\{([\w.-]+)\}\}$/);
    if (exactMatch?.[1] && Object.hasOwn(vars, exactMatch[1])) {
      return vars[exactMatch[1]];
    }
    return tpl.replace(/\{\{([\w.-]+)\}\}/g, (_, k) => (Object.hasOwn(vars, k) ? String(vars[k]) : ''));
  }
  if (Array.isArray(tpl)) return tpl.map((x) => interpolateTemplate(x, vars));
  if (tpl && typeof tpl === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(tpl as Record<string, unknown>)) {
      out[k] = interpolateTemplate(v, vars);
    }
    return out;
  }
  return tpl;
}

const DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES = 4 * 1024 * 1024;

async function readBoundedUpstreamText(resp: Response, maxBytes: number): Promise<string> {
  if (!resp.body) {
    const text = await resp.text();
    if (new TextEncoder().encode(text).byteLength > maxBytes) {
      throw new Error(`上游响应体超过大小上限（${maxBytes} 字节）`);
    }
    return text;
  }
  const reader = resp.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new Error(`上游响应体超过大小上限（${maxBytes} 字节）`);
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function upstreamFetch(
  env: Env,
  source: UpstreamSourceRow,
  targetUrl: string,
  opts: {
    method?: 'GET' | 'POST';
    headers?: Record<string, string>;
    body?: string;
    timeoutMs?: number;
    maxBytes?: number;
  } = {}
): Promise<{ status: number; ok: boolean; json: unknown; rawText: string }> {
  const sec = await decryptSourceSecrets(env, source);
  const method = opts.method || 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(opts.headers || {}),
  };
  const timeoutMs = opts.timeoutMs ?? 12_000;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_UPSTREAM_RESPONSE_BYTES;
  // 发起出站请求前校验目标地址与中继地址，严防内网 SSRF 及非 HTTP(S) 中继地址静默回退直连
  assertSafeOutboundUrl(targetUrl, false);
  const relayUrl = source.proxy_relay_url?.trim() || '';

  let resp: Response;
  if (relayUrl) {
    assertSafeOutboundUrl(relayUrl, false);
    const relayHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    };
    if (sec.proxyRelayToken) {
      relayHeaders['X-Relay-Token'] = sec.proxyRelayToken;
    }
    resp = await fetch(relayUrl, {
      method: 'POST',
      redirect: 'manual',
      headers: relayHeaders,
      signal: AbortSignal.timeout(timeoutMs),
      body: JSON.stringify({
        url: targetUrl,
        method,
        headers,
        body: opts.body,
      }),
    });
  } else {
    resp = await fetch(targetUrl, {
      method,
      redirect: 'manual',
      headers,
      body: method === 'POST' ? opts.body : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  if (isRedirectStatus(resp.status)) {
    void resp.body?.cancel();
    return {
      status: resp.status,
      ok: false,
      json: { error: `安全拦截：上游接口拒绝 HTTP ${resp.status} 重定向` },
      rawText: '',
    };
  }

  const rawText = await readBoundedUpstreamText(resp, maxBytes);
  let json: unknown = {};
  try {
    json = rawText ? JSON.parse(rawText) : {};
  } catch {
    json = { raw: rawText };
  }
  return { status: resp.status, ok: resp.ok, json, rawText };
}

export async function applyAuthToRequest(
  env: Env,
  source: UpstreamSourceRow,
  url: string,
  params: Record<string, unknown>,
  headers: Record<string, string>
): Promise<{ url: string; params: Record<string, unknown>; headers: Record<string, string> }> {
  const sec = await decryptSourceSecrets(env, source);
  const mode = source.auth_mode || 'header_bearer';
  const nextParams: Record<string, unknown> = { ...params };
  const nextHeaders: Record<string, string> = { ...headers };

  if (mode === 'header_bearer') {
    if (sec.apiKey) {
      const hName = source.auth_header || 'Authorization';
      const prefix = source.auth_prefix ?? 'Bearer ';
      nextHeaders[hName] = `${prefix}${sec.apiKey}`;
    }
  } else if (mode === 'query_key') {
    throw new Error('上游 URL 查询参数认证已停用，请改用请求头、正文或签名认证');
  } else if (mode === 'acgfaka_sign' || mode === 'hmac_sha256') {
    const ts = Math.floor(Date.now() / 1000);
    const nonce = generateRandomCode('', 10).toLowerCase();
    if (source.app_id) nextParams.app_id = source.app_id;
    nextParams.timestamp = ts;
    nextParams.nonce = nonce;
    const signSecret = (sec.apiSecret || sec.apiKey || '').trim();
    if (!signSecret) {
      throw Errors.validation('上游签名认证模式缺少 API Secret / API Key，已拒绝发起无密钥签名的出站请求');
    }
    const signature = await signUpstreamParams(mode, nextParams, signSecret);
    nextParams.sign = signature;
    nextParams.signature = signature;
    if (sec.apiKey && source.auth_header) {
      nextHeaders[source.auth_header] = `${source.auth_prefix ?? ''}${sec.apiKey}`;
    }
  } else if (mode === 'custom_body') {
    if (source.app_id) nextParams.app_id = source.app_id;
    if (sec.apiKey) nextParams.api_key = sec.apiKey;
    if (sec.apiSecret) nextParams.api_secret = sec.apiSecret;
  }

  return { url, params: nextParams, headers: nextHeaders };
}

export function upstreamTransport(
  source: UpstreamSourceRow,
  auth: Awaited<ReturnType<typeof applyAuthToRequest>>,
  requestedMethod: 'GET' | 'POST',
  form = false
) {
  const method = source.auth_mode === 'custom_body' ? 'POST' : requestedMethod;
  const url = new URL(auth.url);
  const headers = { ...auth.headers };
  let body: string | undefined;
  if (method === 'GET') {
    for (const [key, value] of Object.entries(auth.params)) url.searchParams.set(key, String(value));
  } else if (form) {
    headers['Content-Type'] = 'application/x-www-form-urlencoded';
    body = new URLSearchParams(
      Object.entries(auth.params).map(([key, value]) => [key, String(value)])
    ).toString();
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(auth.params);
  }
  return { url: url.href, method, headers, body };
}
