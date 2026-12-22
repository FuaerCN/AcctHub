import { WARRANTY_TYPES, type WarrantyStatus, type WarrantyType } from '../constants/enums';
import { BUSINESS_LIMITS } from '../constants/limits';

export interface ProductWarrantyMeta {
  warranty_type: WarrantyType;
  warranty_days: number;
  warranty_summary: string;
}

export interface OrderWarrantyStatus {
  warranty_type: WarrantyType;
  warranty_days: number;
  warranty_summary: string;
  in_warranty: boolean;
  status: WarrantyStatus;
  badge_label: string;
  expires_at: string | null;
  remaining_days: number | null;
}

export interface OrderWarrantySnapshotSource {
  orderWarrantyType?: string | null;
  orderWarrantyDays?: number | null;
  orderWarrantySummary?: string | null;
  orderCreatedAt?: string | null;
  orderDeliveredAt?: string | null;
  prodWarrantyType?: string | null;
  prodWarrantyDays?: number | null;
  prodWarrantySummary?: string | null;
}

/**
 * 统一解析订单与所属商品的质保快照：
 * - 当订单快照未固化质保类型（空串/null）时回退商品质保类型与时长，避免订单侧默认 0 值覆盖商品配置；
 * - 首登质保严格按 deliveredAt 起算，其余按 createdAt 起算。
 */
export function resolveOrderWarrantySnapshot(
  source: OrderWarrantySnapshotSource,
  nowMs = Date.now()
): OrderWarrantyStatus {
  const rawOrderType = String(source.orderWarrantyType ?? '').trim();
  const hasOrderType = VALID_TYPES.has(rawOrderType);
  const effectiveType = normalizeWarrantyType(
    hasOrderType ? rawOrderType : source.prodWarrantyType || 'full_period'
  );
  const orderDays = Number(source.orderWarrantyDays);
  const prodDays = Number(source.prodWarrantyDays);
  const canInheritProdMeta =
    !hasOrderType || normalizeWarrantyType(source.prodWarrantyType || 'full_period') === effectiveType;
  const effectiveDays =
    effectiveType === 'none'
      ? 0
      : Number.isFinite(orderDays) && orderDays > 0
        ? orderDays
        : canInheritProdMeta && Number.isFinite(prodDays) && prodDays > 0
          ? prodDays
          : defaultWarrantyValue(effectiveType);
  const effectiveSummary =
    String(source.orderWarrantySummary || '').trim() ||
    (canInheritProdMeta ? String(source.prodWarrantySummary || '').trim() : '') ||
    '';
  const startAt = effectiveType === 'first_login' ? source.orderDeliveredAt : source.orderCreatedAt;
  return evaluateOrderWarranty(
    startAt,
    {
      warranty_type: effectiveType,
      warranty_days: effectiveDays,
      warranty_summary: effectiveSummary,
    },
    nowMs
  );
}

const VALID_TYPES = new Set<string>(WARRANTY_TYPES);

export function normalizeWarrantyType(raw: unknown): WarrantyType {
  const s = String(raw ?? '').trim();
  return VALID_TYPES.has(s) ? (s as WarrantyType) : 'full_period';
}

export function defaultWarrantyValue(type: WarrantyType): number {
  if (type === 'none') return 0;
  if (type === 'first_login') return BUSINESS_LIMITS.DEFAULT_FIRST_LOGIN_HOURS;
  if (type === 'days') return 7;
  return BUSINESS_LIMITS.DEFAULT_WARRANTY_DAYS;
}

/**
 * 归一化质保时长数值：当传入值非正有限数（如 0、负数、NaN、Infinity）时统一回退到该类型的标准默认值
 */
function normalizePositiveWarrantyValue(type: WarrantyType, value: unknown): number {
  if (type === 'none') return 0;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) {
    return defaultWarrantyValue(type);
  }
  return Math.min(BUSINESS_LIMITS.MAX_WARRANTY_UNITS, Math.max(1, Math.floor(num)));
}

export function buildWarrantySummaryTemplate(type: WarrantyType, value: number): string {
  const n = normalizePositiveWarrantyValue(type, value);
  if (type === 'none') return '无售后质保 · 虚拟数字商品售出不退不换，请核对需求后再下单';
  if (type === 'first_login') return `首登质保 · 交付 ${n} 小时内首次登录失败包换`;
  if (type === 'days') return `${n} 天质保 · 质保期内非人为异常免费补发或换新`;
  return `${n} 天全周期质保 · 掉订阅或非人为封号按质保规则换新/补发`;
}

export function formatWarrantyTypeShort(type?: WarrantyType | string | null, value?: number | null): string {
  const normalized = normalizeWarrantyType(type ?? 'full_period');
  if (normalized === 'none') return '无售后质保';
  const n = normalizePositiveWarrantyValue(normalized, value);
  if (normalized === 'first_login') {
    return `首登质保 (${n}h)`;
  }
  if (normalized === 'days') {
    return `${n} 天质保`;
  }
  return `${n} 天全周期质保`;
}

const SQL_OR_ISO_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,6}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

function parseSqlDate(raw: string): Date {
  const s = String(raw || '').trim();
  if (!s) return new Date(Number.NaN);
  const m = SQL_OR_ISO_DATE_RE.exec(s);
  if (m) {
    const year = Number(m[1]);
    const month = Number(m[2]);
    const day = Number(m[3]);
    const hour = m[4] ? Number(m[4]) : 0;
    const minute = m[5] ? Number(m[5]) : 0;
    const second = m[6] ? Number(m[6]) : 0;
    const ms = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
    if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
      return new Date(Number.NaN);
    }
    const check = new Date(Date.UTC(year, month - 1, day, hour, minute, second, ms));
    if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
      return new Date(Number.NaN);
    }
    const tz = m[8];
    if (!tz || tz.toUpperCase() === 'Z') {
      return check;
    }
    const normalizedTz = tz.includes(':') ? tz : `${tz.slice(0, 3)}:${tz.slice(3)}`;
    const iso = `${m[1]}-${m[2]}-${m[3]}T${m[4] || '00'}:${m[5] || '00'}:${m[6] || '00'}.${String(ms).padStart(3, '0')}${normalizedTz}`;
    return new Date(iso);
  }
  return new Date(s);
}

function formatUtcDateTime(d: Date): string {
  const t = d.getTime();
  if (!Number.isFinite(t)) return '';
  try {
    return d.toISOString().replace('T', ' ').slice(0, 16);
  } catch {
    return '';
  }
}

export function evaluateOrderWarranty(
  warrantyStartAt: string | null | undefined,
  meta?: { warranty_type?: unknown; warranty_days?: unknown; warranty_summary?: unknown } | null,
  nowMs = Date.now()
): OrderWarrantyStatus {
  const safeNowMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  const warrantyType = normalizeWarrantyType(meta?.warranty_type ?? 'full_period');
  const effectiveUnits = normalizePositiveWarrantyValue(warrantyType, meta?.warranty_days);
  const warrantySummary =
    String(meta?.warranty_summary || '').trim() || buildWarrantySummaryTemplate(warrantyType, effectiveUnits);

  if (warrantyType === 'none') {
    return {
      warranty_type: 'none',
      warranty_days: 0,
      warranty_summary: warrantySummary,
      in_warranty: false,
      status: 'none',
      badge_label: '无售后质保',
      expires_at: null,
      remaining_days: null,
    };
  }

  const start = parseSqlDate(warrantyStartAt || '');

  if (warrantyType === 'first_login') {
    const windowHours = effectiveUnits;
    if (!Number.isFinite(start.getTime())) {
      return {
        warranty_type: 'first_login',
        warranty_days: windowHours,
        warranty_summary: warrantySummary,
        in_warranty: false,
        status: 'not_started',
        badge_label: '尚无可核验的交付时间',
        expires_at: null,
        remaining_days: null,
      };
    }
    const expiresMs = start.getTime() + windowHours * 3600 * 1000;
    const diffMs = expiresMs - safeNowMs;
    const inWindow = diffMs > 0;
    const remMins = Math.max(1, Math.ceil(diffMs / (60 * 1000)));
    const remHours = Math.max(1, Math.ceil(diffMs / (3600 * 1000)));
    return {
      warranty_type: 'first_login',
      warranty_days: windowHours,
      warranty_summary: warrantySummary,
      in_warranty: inWindow,
      status: inWindow ? 'first_login' : 'expired',
      badge_label: inWindow
        ? remMins < 60
          ? `首登质保（余 ${remMins} 分钟）`
          : `首登质保（余 ${remHours}h）`
        : '首登质保窗口已过',
      expires_at: formatUtcDateTime(new Date(expiresMs)),
      remaining_days: inWindow ? Math.max(0, Math.ceil(diffMs / (86400 * 1000))) : 0,
    };
  }

  const effectiveDays = effectiveUnits;
  if (!Number.isFinite(start.getTime())) {
    return {
      warranty_type: warrantyType,
      warranty_days: effectiveDays,
      warranty_summary: warrantySummary,
      in_warranty: false,
      status: 'not_started',
      badge_label: '尚无可核验的起算时间',
      expires_at: null,
      remaining_days: null,
    };
  }
  const expiresMs = start.getTime() + effectiveDays * 86400 * 1000;
  const diffMs = expiresMs - safeNowMs;

  if (diffMs > 0) {
    const remDays = Math.ceil(diffMs / (86400 * 1000));
    const remHours = Math.ceil(diffMs / (3600 * 1000));
    return {
      warranty_type: warrantyType,
      warranty_days: effectiveDays,
      warranty_summary: warrantySummary,
      in_warranty: true,
      status: 'in_warranty',
      badge_label:
        remDays > 1 ? `在保质期 · 剩 ${remDays} 天` : `在保质期 · 剩 ${Math.max(1, remHours)} 小时`,
      expires_at: formatUtcDateTime(new Date(expiresMs)),
      remaining_days: remDays,
    };
  }

  const overdueDays = Math.max(1, Math.floor(Math.abs(diffMs) / (86400 * 1000)));
  return {
    warranty_type: warrantyType,
    warranty_days: effectiveDays,
    warranty_summary: warrantySummary,
    in_warranty: false,
    status: 'expired',
    badge_label: `已过保质期（超 ${overdueDays} 天）`,
    expires_at: formatUtcDateTime(new Date(expiresMs)),
    remaining_days: 0,
  };
}
