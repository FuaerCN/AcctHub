/**
 * 邮箱身份归一化与真实公网/局域客户端 IP 判定工具：
 * 用于 Affiliate 防马甲自买刷佣（同邮箱 +tag / Gmail 点号别名 / 同真实 IP 自邀自买）与风控同邮箱挂起单联防。
 */

const GMAIL_DOMAINS = new Set(['gmail.com', 'googlemail.com']);

/**
 * 将邮箱归一化为唯一主体标识：
 * 1) 统一转小写并去除首尾空白；
 * 2) 剥离 RFC 5233 "+subaddress" 子地址标签（如 alice+puppet@example.com -> alice@example.com）；
 * 3) 对 Gmail / Googlemail 合并域名并剥离本地段点号（如 a.l.i.c.e+2@googlemail.com -> alice@gmail.com）。
 */
export function normalizeCanonicalEmailIdentity(rawEmail: string | null | undefined): string {
  const trimmed = String(rawEmail || '')
    .trim()
    .toLowerCase();
  if (!trimmed) return '';
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx <= 0 || atIdx === trimmed.length - 1) return trimmed;

  let local = trimmed.slice(0, atIdx);
  let domain = trimmed.slice(atIdx + 1);

  const plusIdx = local.indexOf('+');
  if (plusIdx > 0) {
    local = local.slice(0, plusIdx);
  }
  if (GMAIL_DOMAINS.has(domain)) {
    domain = 'gmail.com';
    local = local.replace(/\./g, '');
  }
  return `${local}@${domain}`;
}

/**
 * 判断客户端 IP 是否为可用于反自买关联判定的非回环真实地址：
 * 排除空串、unknown、0.0.0.0、127.0.0.0/8 与 IPv6 ::1 / :: 本地测试默认回退地址。
 */
export function isTrackableClientIp(rawIp: string | null | undefined): boolean {
  const ip = String(rawIp || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!ip || ip === 'unknown' || ip === '0.0.0.0' || ip === '::' || ip === '::1') {
    return false;
  }
  if (ip === '127.0.0.1' || ip.startsWith('127.') || ip.startsWith('::ffff:127.')) {
    return false;
  }
  return true;
}
