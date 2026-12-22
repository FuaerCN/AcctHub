import { Errors } from './errors';

/** 将 IPv6 地址文本解析并展开为 8 个 16 位无符号整数（支持零压缩与尾部 IPv4 混合格式） */
export function parseIpv6Groups(rawHost: string): number[] | null {
  const clean =
    rawHost
      .trim()
      .replace(/^\[|\]$/g, '')
      .split('%')[0]
      ?.toLowerCase() ?? '';
  if (!clean.includes(':')) return null;

  const doubleColonParts = clean.split('::');
  if (doubleColonParts.length > 2) return null;

  const parseSegmentList = (seg: string): number[] | null => {
    if (!seg) return [];
    const parts = seg.split(':');
    const out: number[] = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i] ?? '';
      if (part.includes('.')) {
        if (i !== parts.length - 1) return null;
        const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(part);
        if (!m) return null;
        const octets = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
        if (octets.some((n) => n < 0 || n > 255)) return null;
        out.push(((octets[0] ?? 0) << 8) | (octets[1] ?? 0));
        out.push(((octets[2] ?? 0) << 8) | (octets[3] ?? 0));
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(part)) return null;
        out.push(Number.parseInt(part, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSegmentList(doubleColonParts[0] ?? '');
    return groups && groups.length === 8 ? groups : null;
  }

  const head = parseSegmentList(doubleColonParts[0] ?? '');
  const tail = parseSegmentList(doubleColonParts[1] ?? '');
  if (!head || !tail) return null;
  const missing = 8 - (head.length + tail.length);
  if (missing < 1) return null;
  return [...head, ...new Array<number>(missing).fill(0), ...tail];
}

const ALWAYS_BLOCKED_DOMAIN_EXACT = new Set([
  '0.0.0.0',
  '169.254.169.254',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata',
  'localtest.me',
  'lvh.me',
  'nip.io',
  'sslip.io',
  'xip.io',
]);

const ALWAYS_BLOCKED_DOMAIN_SUFFIXES = [
  '.internal',
  '.local',
  '.home.arpa',
  '.cluster.local',
  '.svc',
  '.nip.io',
  '.sslip.io',
  '.xip.io',
  '.localtest.me',
  '.lvh.me',
];

function isRestrictedIpv4Octets(a: number, b: number, c: number, allowLocalhost: boolean): boolean {
  if (a === 127) return !allowLocalhost;
  // 即使 allowLocalhost=true 也始终封锁全零、RFC1918 私网、链路本地/云元数据、CGNAT/阿里云元数据、基准测试/Fake-IP、组播与保留段
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && c === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/**
 * 校验外部出站 URL 安全性，拦截非 HTTP(S) 协议、嵌入凭据、内网单标签主机、DNS 重绑定后缀、
 * 环回地址、RFC1918 私网段、CGNAT、组播保留段、IPv4-mapped IPv6 及云元数据地址，防止 SSRF 攻击
 */
export function assertSafeOutboundUrl(rawUrl: string, allowLocalhost = false): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw Errors.validation('外部接口 URL 格式不合法');
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw Errors.validation('外部接口 URL 仅支持 https:// 或 http:// 协议');
  }

  if (parsed.username || parsed.password) {
    throw Errors.validation('安全拦截：外部接口 URL 不允许嵌入用户名或密码凭据');
  }

  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (rawHost.includes('..')) {
    throw Errors.validation('安全拦截：外部接口 URL 主机名包含非法连续点号');
  }
  const host = rawHost.replace(/\.+$/, '');
  if (!host) {
    throw Errors.validation('外部接口 URL 缺少有效主机名');
  }

  if (
    ALWAYS_BLOCKED_DOMAIN_EXACT.has(host) ||
    host.startsWith('169.254.') ||
    ALWAYS_BLOCKED_DOMAIN_SUFFIXES.some((suffix) => host.endsWith(suffix))
  ) {
    throw Errors.validation('安全拦截：禁止访问云厂商元数据、DNS 重绑定域名或内部私有地址');
  }

  if (!allowLocalhost) {
    if (
      host === 'localhost' ||
      host === '127.0.0.1' ||
      host.startsWith('127.') ||
      host === '::1' ||
      host === '0:0:0:0:0:0:0:1' ||
      host.endsWith('.localhost')
    ) {
      throw Errors.validation('安全拦截：禁止将外部网关指向本地环回地址');
    }
  }

  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4Match) {
    const octets = [Number(ipv4Match[1]), Number(ipv4Match[2]), Number(ipv4Match[3]), Number(ipv4Match[4])];
    if (octets.some((n) => n < 0 || n > 255)) {
      throw Errors.validation('安全拦截：非法 IPv4 地址');
    }
    if (isRestrictedIpv4Octets(octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, allowLocalhost)) {
      throw Errors.validation('安全拦截：禁止将外部网关指向内网私有或保留 IP 地址');
    }
    return parsed;
  }

  const ipv6 = parseIpv6Groups(host);
  if (ipv6) {
    const isAllZero = ipv6.every((g) => g === 0);
    if (isAllZero) {
      throw Errors.validation('安全拦截：禁止将外部网关指向未指定地址');
    }
    const isLoopback = ipv6.slice(0, 7).every((g) => g === 0) && ipv6[7] === 1;
    if (!allowLocalhost && isLoopback) {
      throw Errors.validation('安全拦截：禁止将外部网关指向本地环回地址');
    }
    const isIpv4Mapped = ipv6.slice(0, 5).every((g) => g === 0) && (ipv6[5] === 0xffff || ipv6[5] === 0);
    const isIpv4Translated = ipv6.slice(0, 4).every((g) => g === 0) && ipv6[4] === 0xffff && ipv6[5] === 0;
    const isNat64WellKnown =
      ipv6[0] === 0x0064 &&
      ipv6[1] === 0xff9b &&
      ipv6[2] === 0 &&
      ipv6[3] === 0 &&
      ipv6[4] === 0 &&
      ipv6[5] === 0;
    if ((isIpv4Mapped && !isLoopback) || isIpv4Translated || isNat64WellKnown) {
      const a = ((ipv6[6] ?? 0) >> 8) & 0xff;
      const b = (ipv6[6] ?? 0) & 0xff;
      const c = ((ipv6[7] ?? 0) >> 8) & 0xff;
      if (isRestrictedIpv4Octets(a, b, c, allowLocalhost)) {
        throw Errors.validation('安全拦截：禁止将外部网关指向内网映射 IPv6 地址');
      }
    }
    const isNat64Local = ipv6[0] === 0x0064 && ipv6[1] === 0xff9b && ipv6[2] === 0x0001;
    const g0 = ipv6[0] ?? 0;
    const isDeprecated6to4 = g0 === 0x2002;
    const isDiscardOnly = g0 === 0x0100 && ipv6[1] === 0 && ipv6[2] === 0 && ipv6[3] === 0;
    const isLinkLocal = (g0 & 0xffc0) === 0xfe80;
    const isSiteLocal = (g0 & 0xffc0) === 0xfec0;
    const isUniqueLocal = (g0 & 0xfe00) === 0xfc00;
    const isMulticast = (g0 & 0xff00) === 0xff00;
    if (
      isNat64Local ||
      isDeprecated6to4 ||
      isDiscardOnly ||
      isLinkLocal ||
      isSiteLocal ||
      isUniqueLocal ||
      isMulticast
    ) {
      throw Errors.validation('安全拦截：禁止将外部网关指向内网 IPv6 地址');
    }
    return parsed;
  }

  if (host.includes(':')) {
    throw Errors.validation('安全拦截：非法 IPv6 主机名');
  }

  // 禁止容器/K8s/局域网单标签主机名（如 http://redis:6379、http://postgres/）
  if (!host.includes('.') && !(allowLocalhost && host === 'localhost')) {
    throw Errors.validation('安全拦截：禁止访问无公网域名的内网单标签主机');
  }

  return parsed;
}

/** 判断字符串是否包含 ASCII 控制字符或反斜杠 */
function hasControlOrBackslash(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x5c) {
      return true;
    }
  }
  return false;
}

/** 校验并清洗站内相对重定向路径，拦截反斜杠、控制字符及协议相对路径绕过 */
export function sanitizeSafeRedirectPath(raw?: string, fallback = '/'): string {
  if (typeof raw !== 'string') return fallback;
  if (hasControlOrBackslash(raw)) return fallback;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) return fallback;
  return trimmed;
}

/** 判断 HTTP 状态码是否为 3xx 重定向 */
export function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
