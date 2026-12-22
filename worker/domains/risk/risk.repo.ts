import {
  type RiskControlConfig,
  type RiskEmergencyMode,
  riskControlConfigSchema,
} from '@shared/contracts/risk.contract';
import { normalizeCanonicalEmailIdentity } from '@shared/domain/email-identity';
import { RECOGNIZED_ORDER_STATUSES } from '@shared/domain/order-finance';
import { and, desc, eq, gte, inArray, or, sql } from 'drizzle-orm';
import { ipBlacklist, orders, riskEvents, siteSettings, users } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { parseIpv6Groups } from '../../infra/http';

const RISK_KEYS = [
  'risk_emergency_mode',
  'risk_max_cards_5m',
  'risk_max_cards_1h',
  'risk_max_upstream_daily_spend',
  'risk_review_order_amount_threshold',
  'risk_review_order_qty_threshold',
  'risk_max_pending_orders_per_ip_10m',
  'risk_max_pending_orders_per_email_10m',
  'risk_min_cost_guard_enabled',
  'risk_alert_emails',
] as const;

/** 读取全站 5 维反盗刷风控配置 */
export async function loadRiskControlConfigRepo(db: AppDatabase): Promise<RiskControlConfig> {
  const rows = await db
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, [...RISK_KEYS]));
  const map = new Map(rows.map((r) => [r.key, r.value]));
  return riskControlConfigSchema.parse({
    emergency_mode: map.get('risk_emergency_mode') || 'normal',
    max_cards_5m: map.has('risk_max_cards_5m') ? Number(map.get('risk_max_cards_5m')) : 50,
    max_cards_1h: map.has('risk_max_cards_1h') ? Number(map.get('risk_max_cards_1h')) : 200,
    max_upstream_daily_spend: map.has('risk_max_upstream_daily_spend')
      ? Number(map.get('risk_max_upstream_daily_spend'))
      : 50000,
    review_order_amount_threshold: map.has('risk_review_order_amount_threshold')
      ? Number(map.get('risk_review_order_amount_threshold'))
      : 0,
    review_order_qty_threshold: map.has('risk_review_order_qty_threshold')
      ? Number(map.get('risk_review_order_qty_threshold'))
      : 0,
    max_pending_orders_per_ip_10m: map.has('risk_max_pending_orders_per_ip_10m')
      ? Number(map.get('risk_max_pending_orders_per_ip_10m'))
      : 15,
    max_pending_orders_per_email_10m: map.has('risk_max_pending_orders_per_email_10m')
      ? Number(map.get('risk_max_pending_orders_per_email_10m'))
      : 15,
    min_cost_guard_enabled: map.get('risk_min_cost_guard_enabled') !== '0',
    alert_emails: map.get('risk_alert_emails') || '',
  });
}

/** 写入全站风控配置 */
export async function saveRiskControlConfigRepo(db: AppDatabase, cfg: RiskControlConfig): Promise<void> {
  const entries: Array<[string, string]> = [
    ['risk_emergency_mode', cfg.emergency_mode],
    ['risk_max_cards_5m', String(cfg.max_cards_5m)],
    ['risk_max_cards_1h', String(cfg.max_cards_1h)],
    ['risk_max_upstream_daily_spend', String(cfg.max_upstream_daily_spend)],
    ['risk_review_order_amount_threshold', String(cfg.review_order_amount_threshold)],
    ['risk_review_order_qty_threshold', String(cfg.review_order_qty_threshold)],
    ['risk_max_pending_orders_per_ip_10m', String(cfg.max_pending_orders_per_ip_10m)],
    ['risk_max_pending_orders_per_email_10m', String(cfg.max_pending_orders_per_email_10m)],
    ['risk_min_cost_guard_enabled', cfg.min_cost_guard_enabled ? '1' : '0'],
    ['risk_alert_emails', cfg.alert_emails],
  ];
  for (const [key, value] of entries) {
    await db
      .insert(siteSettings)
      .values({ key, value })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value } });
  }
}

/** 单独快速切换一键紧急止损模式 */
export async function setRiskEmergencyModeRepo(db: AppDatabase, mode: RiskEmergencyMode): Promise<void> {
  await db
    .insert(siteSettings)
    .values({ key: 'risk_emergency_mode', value: mode })
    .onConflictDoUpdate({ target: siteSettings.key, set: { value: mode } });
}

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let num = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    num = (num << 8) | n;
  }
  return num >>> 0;
}

function intToIpv4(num: number): string {
  const u = num >>> 0;
  return `${(u >>> 24) & 0xff}.${(u >>> 16) & 0xff}.${(u >>> 8) & 0xff}.${u & 0xff}`;
}

function ipv6ToBigInt(ip: string): bigint | null {
  const groups = parseIpv6Groups(ip);
  if (!groups) return null;
  let value = 0n;
  for (const g of groups) {
    value = (value << 16n) | BigInt(g);
  }
  return value;
}

function bigIntToCanonicalIpv6(val: bigint): string {
  const groups: number[] = [];
  for (let i = 7; i >= 0; i--) {
    groups.push(Number((val >> BigInt(i * 16)) & 0xffffn));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] === 0) {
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
    return groups.map((g) => g.toString(16)).join(':');
  }
  const left = groups
    .slice(0, bestStart)
    .map((g) => g.toString(16))
    .join(':');
  const right = groups
    .slice(bestStart + bestLen)
    .map((g) => g.toString(16))
    .join(':');
  return `${left}::${right}`;
}

/** 若为 IPv4-mapped IPv6 (::ffff:a.b.c.d)，提取其对应 IPv4 32 位整数以支持交叉匹配 */
function extractMappedIpv4(ip: string): number | null {
  const groups = parseIpv6Groups(ip);
  if (!groups) return null;
  const isMapped = groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff;
  if (!isMapped) return null;
  return (((groups[6] ?? 0) << 16) | (groups[7] ?? 0)) >>> 0;
}

/**
 * 严格校验并归一化 IP / CIDR 黑名单表达式：
 * 1) 拒绝非法 IPv4 八位组（如 999.9.9.9）、非法 CIDR 掩码（如 /99）等静默失效脏规则；
 * 2) 拒绝 < /8（IPv4，如 0.0.0.0/0）或 < /16（IPv6，如 ::/0）的全网封禁自锁死网段及本地回环地址；
 * 3) 自动将主机位清零、折叠 /32 与 /128 单地址及 RFC 5952 IPv6 压缩格式，消除等价规则重复入库。
 */
export function parseAndNormalizeIpBlacklistPattern(
  rawPattern: string
): { ok: true; normalized: string } | { ok: false; error: string } {
  const cleaned = rawPattern
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!cleaned) return { ok: false, error: 'IP 或 CIDR 网段不能为空' };
  const slashCount = (cleaned.match(/\//g) || []).length;
  if (slashCount > 1) return { ok: false, error: 'CIDR 网段格式无效（仅允许包含一个斜杠）' };

  if (slashCount === 1) {
    const slashIdx = cleaned.indexOf('/');
    const base = cleaned.slice(0, slashIdx);
    const bitsStr = cleaned.slice(slashIdx + 1);
    if (!/^\d{1,3}$/.test(bitsStr)) {
      return { ok: false, error: 'CIDR 掩码位数必须为有效整数' };
    }
    const bits = Number(bitsStr);
    const v4 = ipv4ToInt(base) ?? extractMappedIpv4(base);
    if (v4 !== null) {
      if (bits < 8 || bits > 32) {
        return { ok: false, error: 'IPv4 CIDR 掩码位数须在 /8 至 /32 之间（禁止过宽网段全站误封）' };
      }
      const mask = bits === 32 ? 0xffffffff : (~0 << (32 - bits)) >>> 0;
      const net = (v4 & mask) >>> 0;
      if (net === 0 || net >>> 24 === 127) {
        return { ok: false, error: '禁止将本地回环或 0.0.0.0 保留网段列入黑名单' };
      }
      return { ok: true, normalized: bits === 32 ? intToIpv4(net) : `${intToIpv4(net)}/${bits}` };
    }
    const v6 = ipv6ToBigInt(base);
    if (v6 !== null) {
      if (bits < 16 || bits > 128) {
        return { ok: false, error: 'IPv6 CIDR 掩码位数须在 /16 至 /128 之间（禁止过宽网段全站误封）' };
      }
      const shift = BigInt(128 - bits);
      const netV6 = shift === 0n ? v6 : (v6 >> shift) << shift;
      if (netV6 === 0n || netV6 === 1n) {
        return { ok: false, error: '禁止将 IPv6 未指定或本地回环地址列入黑名单' };
      }
      const canon = bigIntToCanonicalIpv6(netV6);
      return { ok: true, normalized: bits === 128 ? canon : `${canon}/${bits}` };
    }
    return { ok: false, error: '请输入合法的 IPv4 / IPv6 地址或 CIDR 网段' };
  }

  const singleV4 = ipv4ToInt(cleaned) ?? extractMappedIpv4(cleaned);
  if (singleV4 !== null) {
    if (singleV4 === 0 || singleV4 >>> 24 === 127) {
      return { ok: false, error: '禁止将本地回环或 0.0.0.0 地址列入黑名单' };
    }
    return { ok: true, normalized: intToIpv4(singleV4) };
  }
  const singleV6 = ipv6ToBigInt(cleaned);
  if (singleV6 !== null) {
    if (singleV6 === 0n || singleV6 === 1n) {
      return { ok: false, error: '禁止将 IPv6 未指定或本地回环地址列入黑名单' };
    }
    return { ok: true, normalized: bigIntToCanonicalIpv6(singleV6) };
  }
  return { ok: false, error: '请输入合法的 IPv4 / IPv6 地址或 CIDR 网段' };
}

export function matchesIpPattern(ip: string, pattern: string): boolean {
  const target = ip
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  const pat = pattern
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (!target || !pat) return false;
  if (target === pat) return true;

  if (pat.includes('/')) {
    const slashIdx = pat.indexOf('/');
    const base = pat.slice(0, slashIdx);
    const bits = Number(pat.slice(slashIdx + 1));
    const ipInt = ipv4ToInt(target) ?? extractMappedIpv4(target);
    const baseInt = ipv4ToInt(base) ?? extractMappedIpv4(base);
    if (ipInt !== null && baseInt !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
      const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
      return (ipInt & mask) === (baseInt & mask);
    }
    const ipV6 = ipv6ToBigInt(target);
    const baseV6 = ipv6ToBigInt(base);
    if (ipV6 !== null && baseV6 !== null && Number.isInteger(bits) && bits >= 0 && bits <= 128) {
      const shift = BigInt(128 - bits);
      return ipV6 >> shift === baseV6 >> shift;
    }
    return false;
  }

  const ipV4 = ipv4ToInt(target) ?? extractMappedIpv4(target);
  const patV4 = ipv4ToInt(pat) ?? extractMappedIpv4(pat);
  if (ipV4 !== null && patV4 !== null) {
    return ipV4 === patV4;
  }
  const ipV6 = ipv6ToBigInt(target);
  const patV6 = ipv6ToBigInt(pat);
  if (ipV6 !== null && patV6 !== null) {
    return ipV6 === patV6;
  }
  return false;
}

/** 检查 IP 是否命中全站 IP / CIDR 黑名单（支持 IPv6 规范化展开与 CIDR，不截断规则集） */
export async function isIpBlacklistedRepo(db: AppDatabase, ip: string): Promise<boolean> {
  const cleanIp = ip.trim();
  if (!cleanIp) return false;
  const rows = await db.select({ ipPattern: ipBlacklist.ipPattern }).from(ipBlacklist);
  return rows.some((r) => matchesIpPattern(cleanIp, r.ipPattern));
}

export async function listIpBlacklistRepo(db: AppDatabase) {
  return db.select().from(ipBlacklist).orderBy(desc(ipBlacklist.id)).limit(200);
}

export async function findIpBlacklistByIdRepo(db: AppDatabase, id: number) {
  return db.select().from(ipBlacklist).where(eq(ipBlacklist.id, id)).get();
}

export async function addIpBlacklistRepo(
  db: AppDatabase,
  input: { ipPattern: string; reason: string; createdBy: string }
) {
  const [row] = await db
    .insert(ipBlacklist)
    .values({
      ipPattern: input.ipPattern.trim(),
      reason: input.reason.trim().slice(0, 180),
      createdBy: input.createdBy,
    })
    .onConflictDoUpdate({
      target: ipBlacklist.ipPattern,
      set: { reason: input.reason.trim().slice(0, 180), createdBy: input.createdBy },
    })
    .returning();
  return row;
}

export async function removeIpBlacklistRepo(db: AppDatabase, id: number): Promise<void> {
  await db.delete(ipBlacklist).where(eq(ipBlacklist.id, id));
}

/** 统计近 N 分钟内全站已交付出卡件数（跨边缘节点 D1 全局准确计数） */
export async function countDeliveredCardsInWindowRepo(db: AppDatabase, minutes: number): Promise<number> {
  const rows = await db
    .select({ total: sql<number>`COALESCE(SUM(${orders.quantity}), 0)` })
    .from(orders)
    .where(
      and(
        inArray(orders.status, RECOGNIZED_ORDER_STATUSES),
        gte(orders.createdAt, sql`datetime('now', ${`-${Math.max(1, minutes)} minutes`})`)
      )
    );
  return Number(rows[0]?.total || 0);
}

/** 统计今日全站上游采购累计成本支出 */
export async function sumUpstreamSpendTodayRepo(db: AppDatabase): Promise<number> {
  const rows = await db
    .select({ total: sql<number>`COALESCE(SUM(${orders.upstreamCostTotal}), 0)` })
    .from(orders)
    .where(and(gte(orders.createdAt, sql`date('now')`), sql`${orders.upstreamCostTotal} > 0`));
  return Number(Number(rows[0]?.total || 0).toFixed(2));
}

/**
 * 统计近 N 分钟内同 IP 与同归一化邮箱主体（合并 +tag 子地址与 Gmail 点号别名）的待支付挂起单数量：
 * 阻断攻击者轮换 attacker+1@gmail.com、attacker+2@gmail.com 绕过单邮箱挂单上限锁死预选卡密库存。
 */
export async function countPendingOrdersInWindowRepo(
  db: AppDatabase,
  buyerIp: string,
  email: string,
  minutes: number
): Promise<{ byIp: number; byEmail: number }> {
  const timeCond = gte(orders.createdAt, sql`datetime('now', ${`-${Math.max(1, minutes)} minutes`})`);
  const canonicalTarget = normalizeCanonicalEmailIdentity(email);
  const atIdx = canonicalTarget.lastIndexOf('@');
  const domain = atIdx > 0 ? canonicalTarget.slice(atIdx + 1) : '';
  const domainCond =
    domain === 'gmail.com'
      ? or(
          sql`lower(${orders.contactEmail}) like '%@gmail.com'`,
          sql`lower(${orders.contactEmail}) like '%@googlemail.com'`
        )
      : domain && /^[a-z0-9.-]+$/.test(domain)
        ? sql`lower(${orders.contactEmail}) like ${`%@${domain}`}`
        : eq(orders.contactEmail, email);

  const [ipRows, emailCandidateRows] = await Promise.all([
    buyerIp
      ? db
          .select({ c: sql<number>`count(*)` })
          .from(orders)
          .where(and(eq(orders.status, 'pending_payment'), eq(orders.buyerIp, buyerIp), timeCond))
      : Promise.resolve([{ c: 0 }]),
    canonicalTarget
      ? db
          .select({ contactEmail: orders.contactEmail })
          .from(orders)
          .where(and(eq(orders.status, 'pending_payment'), timeCond, domainCond))
          .limit(200)
      : Promise.resolve([] as Array<{ contactEmail: string }>),
  ]);
  const byEmail = canonicalTarget
    ? emailCandidateRows.filter((r) => normalizeCanonicalEmailIdentity(r.contactEmail) === canonicalTarget)
        .length
    : 0;
  return { byIp: Number(ipRows[0]?.c || 0), byEmail };
}

/** 查询近期是否已有同类风控告警（冷却窗口防邮件轰炸死循环） */
export async function hasRecentRiskEventRepo(
  db: AppDatabase,
  eventType: string,
  cooldownMinutes: number
): Promise<boolean> {
  const rows = await db
    .select({ id: riskEvents.id })
    .from(riskEvents)
    .where(
      and(
        eq(riskEvents.eventType, eventType),
        gte(riskEvents.createdAt, sql`datetime('now', ${`-${Math.max(1, cooldownMinutes)} minutes`})`)
      )
    )
    .limit(1);
  return rows.length > 0;
}

export async function insertRiskEventRepo(
  db: AppDatabase,
  input: {
    eventType: string;
    severity?: string;
    orderNo?: string;
    buyerIp?: string;
    contactEmail?: string;
    summary: string;
    detailJson?: string;
    mailAlertCount?: number;
  }
) {
  const [row] = await db
    .insert(riskEvents)
    .values({
      eventType: input.eventType,
      severity: input.severity || 'critical',
      orderNo: input.orderNo || '',
      buyerIp: input.buyerIp || '',
      contactEmail: input.contactEmail || '',
      summary: input.summary.slice(0, 500),
      detailJson: input.detailJson || '{}',
      mailAlertCount: input.mailAlertCount ?? 0,
    })
    .returning();
  return row;
}

export async function listRiskEventsRepo(db: AppDatabase, limit = 80) {
  return db
    .select()
    .from(riskEvents)
    .orderBy(desc(riskEvents.id))
    .limit(Math.min(200, Math.max(1, limit)));
}

export async function listSuperAdminEmailsRepo(db: AppDatabase): Promise<string[]> {
  const rows = await db
    .select({ email: users.email })
    .from(users)
    .where(and(eq(users.role, 'admin'), inArray(users.status, ['active', ''])));
  return rows.map((r) => r.email).filter(Boolean);
}

export async function findSiteBrandNameRepo(db: AppDatabase): Promise<string> {
  const rows = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, 'brand_name'))
    .limit(1);
  return rows[0]?.value || 'AcctHub';
}

export async function countRiskReviewOrdersRepo(db: AppDatabase): Promise<number> {
  const rows = await db
    .select({ c: sql<number>`count(*)` })
    .from(orders)
    .where(eq(orders.status, 'risk_review'));
  return Number(rows[0]?.c || 0);
}
