import {
  fromBase64UrlSafe,
  generateRandomCode as generateUnbiasedCode,
  timingSafeEqual,
  toBase64UrlBytes,
  verifyPassword as verifyAnyPasswordHash,
} from './crypto';

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** 使用 PBKDF2-SHA256（60,000 次迭代）加盐哈希用户密码 */
export async function hashPassword(password: string, existingSalt?: string): Promise<string> {
  const saltBytes = existingSalt
    ? fromBase64UrlSafe(existingSalt)
    : crypto.getRandomValues(new Uint8Array(16));
  if (!saltBytes || saltBytes.length === 0) {
    throw new Error('Invalid password salt');
  }
  const keyMaterial = await crypto.subtle.importKey('raw', encoder.encode(password), 'PBKDF2', false, [
    'deriveBits',
  ]);
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: saltBytes.buffer as ArrayBuffer,
      iterations: 60000,
      hash: 'SHA-256',
    },
    keyMaterial,
    256
  );
  return `${toBase64UrlBytes(saltBytes)}.${toBase64UrlBytes(new Uint8Array(derived))}`;
}

/** 常量时间校验明文密码与已存储哈希（畸形存储值安全返回 false，不会抛 500） */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  return verifyAnyPasswordHash(password, stored);
}

async function hmacSign(data: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, encoder.encode(data));
  return toBase64UrlBytes(new Uint8Array(sig));
}

export const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;

/** 签发 HS256 JWT 令牌 */
export async function signToken(
  payload: Record<string, unknown>,
  secret: string,
  exp = Math.floor(Date.now() / 1000) + SESSION_TTL_SECONDS
): Promise<string> {
  const header = toBase64UrlBytes(encoder.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = toBase64UrlBytes(encoder.encode(JSON.stringify({ ...payload, exp })));
  const sig = await hmacSign(`${header}.${body}`, secret);
  return `${header}.${body}.${sig}`;
}

/** 常量时间验签并解析 HS256 JWT（拒绝非 HS256 算法与过期令牌） */
export async function verifyToken(token: string, secret: string): Promise<Record<string, unknown> | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, body, sig] = parts;
  if (!header || !body || !sig) return null;
  const expected = await hmacSign(`${header}.${body}`, secret);
  if (!timingSafeEqual(expected, sig)) return null;
  try {
    const headerBytes = fromBase64UrlSafe(header);
    const bodyBytes = fromBase64UrlSafe(body);
    if (!headerBytes || !bodyBytes) return null;
    const parsedHeader = JSON.parse(decoder.decode(headerBytes)) as { alg?: string };
    if (parsedHeader.alg !== 'HS256') return null;
    const payload = JSON.parse(decoder.decode(bodyBytes)) as Record<string, unknown>;
    if (!Number.isSafeInteger(payload.exp) || Number(payload.exp) <= Math.floor(Date.now() / 1000)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

/** 平台保留子域黑名单，防止代理抢注系统级子域 */
export const RESERVED_SUBDOMAINS = new Set([
  'www',
  'api',
  'admin',
  'app',
  'edge',
  'mail',
  'smtp',
  'cdn',
  'static',
  'assets',
  'root',
  'system',
  'support',
  'help',
  'docs',
  'auth',
  'login',
  'oauth',
  'pay',
  'billing',
  'status',
  'ns1',
  'ns2',
  'ftp',
  'localhost',
]);

/** 规范化代理分站子域 Slug */
export function normalizeSubdomainSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .slice(0, 24);
}

/** 生成高熵分段随机凭证/API Key/CDK 码（每 4 位插入连字符，无模偏差） */
export function generateRandomCode(prefix: string, length = 16): string {
  return generateUnbiasedCode(prefix, length, { groupSize: 4 });
}
