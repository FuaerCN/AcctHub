/**
 * 安全跳转路径与外部链接白名单校验工具（防止开放重定向与协议相对 //evil.com 绕过）
 */

const SAFE_ORIGIN = 'https://accthub.invalid';

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isSafeRelativePath(candidate: string): boolean {
  if (!candidate || hasControlChars(candidate)) return false;
  if (candidate.includes('\\')) return false;
  if (!candidate.startsWith('/') || candidate.startsWith('//')) return false;
  try {
    const parsed = new URL(candidate, SAFE_ORIGIN);
    return parsed.origin === SAFE_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * 清洗站内重定向路径：仅允许单斜杠开头的安全站内路径（保留合法 ?query 与 #hash），
 * 拦截 `//evil.com`、`/\evil.com`、`javascript:`、外部域名及控制字符。
 */
export function sanitizeSafeRedirectPath(raw: string | null | undefined, fallback = '/'): string {
  const safeFallback = isSafeRelativePath(fallback.trim()) ? fallback.trim() : '/';
  if (typeof raw !== 'string') return safeFallback;
  const trimmed = raw.trim();
  if (!isSafeRelativePath(trimmed)) return safeFallback;
  try {
    const parsed = new URL(trimmed, SAFE_ORIGIN);
    if (parsed.origin !== SAFE_ORIGIN) return safeFallback;
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return safeFallback;
  }
}

/**
 * 校验跳转链接协议安全性：仅允许 `https?://` 外链或安全站内相对路径（`/path`）。
 */
export function isSafeNavigateUrl(url: string | null | undefined): boolean {
  if (typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed || hasControlChars(trimmed)) return false;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      return parsed.protocol === 'http:' || parsed.protocol === 'https:';
    } catch {
      return false;
    }
  }
  return isSafeRelativePath(trimmed);
}
