import { type AdminAuditLogsQuery, formatCsvRow } from '@shared/index';
import { and, desc, eq, gte, or, sql } from 'drizzle-orm';
import { type AdminAuditLogRow, adminAuditLogs } from '../db/schema/core';
import type { AppDatabase } from './db';
import { containsInsensitiveLike } from './sql-like';

const SENSITIVE_KEY_PATTERN =
  /(^key$|secret|password|passwd|passphrase|token|api[_-]?key|private[_-]?key|access[_-]?key|signing[_-]?key|smtp[_-]?pass|totp|otpauth|recovery[_-]?code|reset[_-]?code|backup[_-]?code|auth[_-]?code|credential|bearer|jwt|cards?_text|card_content|card[_-]?keys?|cdk[_-]?codes?|replacement[_-]?cards?|delivered_payload|lines|authorization|cookie)/i;
const SAFE_BOOLEAN_FLAG_KEY_PATTERN = /^has_|_(changed|updated|configured|enabled|verified)$/i;

/** 递归脱敏审计对象中的密钥、密码与卡密明文，防止敏感凭证落入日志表 */
function sanitizeAuditValue(input: unknown, depth = 0): unknown {
  if (depth > 5) return '[DepthTruncated]';
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    return input.length > 500 ? `${input.slice(0, 500)}…[len=${input.length}]` : input;
  }
  if (typeof input === 'number' || typeof input === 'boolean') return input;
  if (Array.isArray(input)) {
    return input.slice(0, 30).map((item) => sanitizeAuditValue(item, depth + 1));
  }
  if (typeof input === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (
        SENSITIVE_KEY_PATTERN.test(k) &&
        !(typeof v === 'boolean' && SAFE_BOOLEAN_FLAG_KEY_PATTERN.test(k))
      ) {
        if (typeof v === 'string' && v.trim()) {
          out[k] = `***(len=${v.trim().length})`;
        } else if (v) {
          out[k] = '***';
        } else {
          out[k] = '';
        }
      } else {
        out[k] = sanitizeAuditValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(input);
}

export interface AuditActorContext {
  actorUserId: number;
  actorEmail: string;
  actorRole: string;
  ip?: string;
  userAgent?: string;
  requestId?: string;
}

export interface RecordAdminAuditInput {
  action: string;
  targetType: string;
  targetId?: string | number;
  summary: string;
  before?: unknown;
  after?: unknown;
}

/** 写入一条运营总控操作审计日志（不会因日志写入异常阻断主业务） */
export async function recordAdminAudit(
  db: AppDatabase,
  actor: AuditActorContext,
  entry: RecordAdminAuditInput
): Promise<void> {
  try {
    const beforeJson = entry.before !== undefined ? JSON.stringify(sanitizeAuditValue(entry.before)) : '{}';
    const afterJson = entry.after !== undefined ? JSON.stringify(sanitizeAuditValue(entry.after)) : '{}';
    await db.insert(adminAuditLogs).values({
      actorUserId: actor.actorUserId,
      actorEmail: actor.actorEmail.slice(0, 120),
      actorRole: actor.actorRole.slice(0, 32),
      action: entry.action.slice(0, 80),
      targetType: entry.targetType.slice(0, 64),
      targetId: entry.targetId !== undefined ? String(entry.targetId).slice(0, 80) : '',
      summary: entry.summary.slice(0, 240),
      beforeJson: beforeJson.slice(0, 4000),
      afterJson: afterJson.slice(0, 4000),
      ip: (actor.ip || '').slice(0, 64),
      userAgent: (actor.userAgent || '').slice(0, 200),
      requestId: (actor.requestId || '').slice(0, 64),
    });
  } catch (err) {
    console.warn('写入管理操作审计日志失败:', err instanceof Error ? err.message : String(err));
  }
}

const NESTED_SUBRESOURCE_SEGMENTS = new Set([
  'bindings',
  'items',
  'orders',
  'local-orders',
  'tickets',
  'flash-sales',
  'group-buys',
  'bundles',
  'pricing-rules',
  'renewals',
]);

const NON_TARGET_ACTION_SEGMENTS = new Set([
  'reorder',
  'generate',
  'csv',
  'test',
  'setup',
  'enable',
  'disable',
  'status',
  'emergency',
  'ip-blacklist',
  'test-alert',
  'sync-fx',
  'loss-preview',
  'reconciliation',
  'cashflows',
  'lookup',
  'export',
  'config',
  'optimize-product',
  'run-maintenance',
]);

/** 根据后台管理 HTTP 请求路径映射语义化的动作分类与目标对象 */
export function resolveAdminRouteAuditMeta(
  method: string,
  pathname: string
): { action: string; targetType: string; targetId: string } {
  const clean = pathname.replace(/^\/api\/admin\/?/, '').replace(/\/+$/, '');
  const parts = clean.split('/').filter(Boolean);
  const resource = parts[0] || 'system';
  if (
    method === 'POST' &&
    resource === 'upstreams' &&
    parts[1] === 'local-orders' &&
    parts[3] === 'manual-fulfill'
  ) {
    return { action: 'upstreams.create_or_exec.manual-fulfill', targetType: resource, targetId: parts[2] };
  }
  if (
    method === 'GET' &&
    resource === 'products' &&
    parts[1] &&
    parts[2] === 'cards' &&
    parts[3] === 'export'
  ) {
    return { action: 'products.export_cards', targetType: 'products', targetId: parts[1] };
  }
  if (method === 'GET' && resource === 'cards' && parts[1] === 'lookup') {
    return { action: 'cards.lookup', targetType: 'cards', targetId: '' };
  }
  if (method === 'GET' && resource === 'audit-logs' && parts[1] === 'csv') {
    return { action: 'audit-logs.export_csv', targetType: 'audit-logs', targetId: '' };
  }
  if (method === 'GET' && resource === 'finance' && parts[1] === 'reconciliation' && parts[2] === 'csv') {
    return { action: 'finance.export_reconciliation_csv', targetType: 'finance', targetId: '' };
  }
  if (
    method === 'POST' &&
    resource === '2fa' &&
    (parts[1] === 'enable' || parts[1] === 'disable' || parts[1] === 'setup')
  ) {
    return { action: `2fa.${parts[1]}`, targetType: '2fa', targetId: '' };
  }
  const verb = method === 'DELETE' ? 'delete' : method === 'POST' ? 'create_or_exec' : 'update';
  if (parts[1] && NESTED_SUBRESOURCE_SEGMENTS.has(parts[1])) {
    const subResource = parts[1];
    const nestedTargetId = parts[2] && !NON_TARGET_ACTION_SEGMENTS.has(parts[2]) ? parts[2] : '';
    const nestedAction = parts[3] ? `.${parts[3]}` : parts[2] && !nestedTargetId ? `.${parts[2]}` : '';
    return {
      action: `${resource}.${subResource}.${verb}${nestedAction}`,
      targetType: `${resource}.${subResource}`,
      targetId: nestedTargetId,
    };
  }
  const targetId = parts[1] && !NON_TARGET_ACTION_SEGMENTS.has(parts[1]) ? parts[1] : '';
  const sub = parts[2] ? `.${parts[2]}` : parts[1] && !targetId ? `.${parts[1]}` : '';
  return {
    action: `${resource}.${verb}${sub}`,
    targetType: resource,
    targetId,
  };
}

/** 分页检索总控操作审计日志 */
export async function queryAdminAuditLogs(
  db: AppDatabase,
  query: AdminAuditLogsQuery
): Promise<AdminAuditLogRow[]> {
  const rawDays = Number(query.days);
  const rawLimit = Number(query.limit);
  const days = Number.isFinite(rawDays) && rawDays > 0 ? Math.max(1, Math.min(365, Math.trunc(rawDays))) : 30;
  const limit =
    Number.isFinite(rawLimit) && rawLimit > 0 ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 80;
  const conditions = [gte(adminAuditLogs.createdAt, sql`datetime('now', ${`-${days} days`})`)];

  if (query.action) {
    conditions.push(containsInsensitiveLike(adminAuditLogs.action, query.action));
  }
  if (query.target_type) {
    conditions.push(eq(adminAuditLogs.targetType, query.target_type));
  }
  if (query.q) {
    const orExpr = or(
      containsInsensitiveLike(adminAuditLogs.actorEmail, query.q),
      containsInsensitiveLike(adminAuditLogs.summary, query.q),
      containsInsensitiveLike(adminAuditLogs.targetId, query.q),
      containsInsensitiveLike(adminAuditLogs.action, query.q)
    );
    if (orExpr) conditions.push(orExpr);
  }

  const orderByCols = query.target_type
    ? [desc(adminAuditLogs.id)]
    : [desc(adminAuditLogs.createdAt), desc(adminAuditLogs.id)];
  const rows = await db
    .select()
    .from(adminAuditLogs)
    .where(and(...conditions))
    .orderBy(...orderByCols)
    .limit(limit);
  return rows.map((row) => ({ ...row, beforeJson: '{}', afterJson: readSafeAuditSnapshot(row) }));
}

function readSafeAuditSnapshot(row: AdminAuditLogRow): string {
  try {
    const value = JSON.parse(row.afterJson) as Record<string, unknown>;
    if (row.action === 'setup.initialize' && row.targetType === 'system') {
      return JSON.stringify({
        ...(typeof value.admin_email === 'string' ? { admin_email: value.admin_email } : {}),
        ...(typeof value.brand_name === 'string' ? { brand_name: value.brand_name } : {}),
      });
    }
    if (row.action === 'payment-plugins.update') {
      return JSON.stringify({
        ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
        ...(typeof value.credentials_updated === 'boolean'
          ? { credentials_updated: value.credentials_updated }
          : {}),
      });
    }
    if (row.action === 'upstreams.create_or_exec.manual-fulfill' && typeof value.count === 'number') {
      return JSON.stringify({ count: value.count });
    }
    if (
      (row.action === 'agent-tiers.create_or_exec' || row.action === 'agent-tiers.update') &&
      typeof value.loss_discount_rate === 'number' &&
      typeof value.loss_cost_version === 'string' &&
      /^[a-f0-9]{64}$/.test(value.loss_cost_version)
    ) {
      return JSON.stringify({
        loss_discount_rate: value.loss_discount_rate,
        loss_cost_version: value.loss_cost_version,
      });
    }
    if ((row.action === '2fa.enable' || row.action === '2fa.disable') && typeof value.enabled === 'boolean') {
      return JSON.stringify({ enabled: value.enabled });
    }
    if (row.action === 'products.export_cards' && typeof value.exported_count === 'number') {
      return JSON.stringify({ exported_count: value.exported_count });
    }
    if (
      (row.action === 'audit-logs.export_csv' || row.action === 'finance.export_reconciliation_csv') &&
      typeof value.exported_rows === 'number'
    ) {
      return JSON.stringify({ exported_rows: value.exported_rows });
    }
    if (row.action === 'cards.lookup' && typeof value.matched_count === 'number') {
      return JSON.stringify({
        matched_count: value.matched_count,
        ...(typeof value.query_length === 'number' ? { query_length: value.query_length } : {}),
      });
    }
    if (row.action === 'oauth.update.config' && typeof value.credentials_updated === 'boolean') {
      const enabledProviders = Array.isArray(value.enabled_providers)
        ? value.enabled_providers.filter((item): item is string => typeof item === 'string').slice(0, 12)
        : [];
      return JSON.stringify({
        ...(typeof value.callback_base_url_configured === 'boolean'
          ? { callback_base_url_configured: value.callback_base_url_configured }
          : {}),
        enabled_providers: enabledProviders,
        credentials_updated: value.credentials_updated,
      });
    }
    if (row.action === 'mail-config.update' && typeof value.credentials_updated === 'boolean') {
      return JSON.stringify({
        ...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
        ...(typeof value.enabled === 'boolean' ? { enabled: value.enabled } : {}),
        credentials_updated: value.credentials_updated,
      });
    }
    if (row.action === 'agents.update') {
      const safeAgentPatch = {
        ...(typeof value.status === 'string' ? { status: value.status } : {}),
        ...(typeof value.tier_id === 'number' ? { tier_id: value.tier_id } : {}),
        ...(typeof value.commission_rate === 'number' ? { commission_rate: value.commission_rate } : {}),
        ...(typeof value.markup_percent === 'number' ? { markup_percent: value.markup_percent } : {}),
        ...(value.allow_private_products_override === null ||
        typeof value.allow_private_products_override === 'number'
          ? { allow_private_products_override: value.allow_private_products_override }
          : {}),
        ...(value.allow_own_payment_override === null || typeof value.allow_own_payment_override === 'number'
          ? { allow_own_payment_override: value.allow_own_payment_override }
          : {}),
      };
      if (Object.keys(safeAgentPatch).length > 0) {
        return JSON.stringify(safeAgentPatch);
      }
    }
    if (row.action === 'member.adjust_balance' && typeof value.delta === 'number') {
      return JSON.stringify({
        ...(typeof value.balance === 'number' ? { balance: value.balance } : {}),
        delta: value.delta,
        ...(typeof value.ref_no === 'string' ? { ref_no: value.ref_no } : {}),
        ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
      });
    }
    if (
      (row.action === 'member.status_active' || row.action === 'member.status_blacklisted') &&
      typeof value.status === 'string'
    ) {
      return JSON.stringify({
        status: value.status,
        ...(typeof value.status_note === 'string' ? { status_note: value.status_note } : {}),
      });
    }
    if (
      (row.action === 'member.reset_password' || row.action === 'member.revoke_sessions') &&
      typeof value.sessions_revoked === 'boolean'
    ) {
      return JSON.stringify({ sessions_revoked: value.sessions_revoked });
    }
    if (row.action === 'member.delete' && value.deleted === true) {
      return JSON.stringify({
        deleted: true,
        ...(typeof value.role === 'string' ? { role: value.role } : {}),
      });
    }
    if (row.action === 'admin.change_password' && typeof value.sessions_revoked === 'boolean') {
      return JSON.stringify({
        sessions_revoked: value.sessions_revoked,
        ...(typeof value.totp_verified === 'boolean' ? { totp_verified: value.totp_verified } : {}),
        ...(typeof value.via === 'string' ? { via: value.via } : {}),
      });
    }
    if (row.action === 'risk.config_update' && typeof value.emergency_mode === 'string') {
      return JSON.stringify({
        emergency_mode: value.emergency_mode,
        ...(typeof value.max_cards_5m === 'number' ? { max_cards_5m: value.max_cards_5m } : {}),
        ...(typeof value.max_cards_1h === 'number' ? { max_cards_1h: value.max_cards_1h } : {}),
        ...(typeof value.max_upstream_daily_spend === 'number'
          ? { max_upstream_daily_spend: value.max_upstream_daily_spend }
          : {}),
        ...(typeof value.review_order_amount_threshold === 'number'
          ? { review_order_amount_threshold: value.review_order_amount_threshold }
          : {}),
        ...(typeof value.review_order_qty_threshold === 'number'
          ? { review_order_qty_threshold: value.review_order_qty_threshold }
          : {}),
        ...(typeof value.max_pending_orders_per_ip_10m === 'number'
          ? { max_pending_orders_per_ip_10m: value.max_pending_orders_per_ip_10m }
          : {}),
        ...(typeof value.max_pending_orders_per_email_10m === 'number'
          ? { max_pending_orders_per_email_10m: value.max_pending_orders_per_email_10m }
          : {}),
        ...(typeof value.min_cost_guard_enabled === 'boolean'
          ? { min_cost_guard_enabled: value.min_cost_guard_enabled }
          : {}),
        alert_emails_configured:
          typeof value.alert_emails === 'string' && value.alert_emails.trim().length > 0,
      });
    }
    if (row.action === 'risk.emergency_switch' && typeof value.emergency_mode === 'string') {
      return JSON.stringify({
        emergency_mode: value.emergency_mode,
        ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
      });
    }
    if (row.action === 'risk.ip_blacklist_add' && typeof value.ip_pattern === 'string') {
      return JSON.stringify({
        ...(typeof value.id === 'number' ? { id: value.id } : {}),
        ip_pattern: value.ip_pattern,
        ...(typeof value.reason === 'string' ? { reason: value.reason } : {}),
      });
    }
    if (
      (row.action === 'webhook.create' || row.action === 'webhook.update') &&
      typeof value.url === 'string'
    ) {
      return JSON.stringify({
        ...(typeof value.id === 'number' ? { id: value.id } : {}),
        url: value.url,
        ...(typeof value.allow_fulfill_override === 'boolean'
          ? { allow_fulfill_override: value.allow_fulfill_override }
          : {}),
      });
    }
    if (row.action === 'notify.config_update' && typeof value.tg_token_changed === 'boolean') {
      const safeEvents = Array.isArray(value.events)
        ? value.events.filter((item): item is string => typeof item === 'string').slice(0, 20)
        : undefined;
      return JSON.stringify({
        tg_token_changed: value.tg_token_changed,
        ...(typeof value.webhook_url === 'string' ? { webhook_url: value.webhook_url } : {}),
        ...(safeEvents ? { events: safeEvents } : {}),
        ...(typeof value.low_stock_threshold === 'number'
          ? { low_stock_threshold: value.low_stock_threshold }
          : {}),
      });
    }
    if (row.action === 'ticket.status_update' && typeof value.status === 'string') {
      return JSON.stringify({ status: value.status });
    }
    if (row.action === 'ticket.after_sale_replace' && typeof value.source === 'string') {
      return JSON.stringify({
        source: value.source,
        ...(typeof value.quantity === 'number' ? { quantity: value.quantity } : {}),
        ...(typeof value.upstream_order_no === 'string'
          ? { upstream_order_no: value.upstream_order_no }
          : {}),
        ...(typeof value.cost === 'number' ? { cost: value.cost } : {}),
      });
    }
    if (
      (row.action === 'order.approve_risk' || row.action === 'order.manual_confirm') &&
      typeof value.status === 'string'
    ) {
      return JSON.stringify({
        status: value.status,
        ...(typeof value.manual === 'boolean' ? { manual: value.manual } : {}),
        ...(typeof value.refunded_on_conflict === 'boolean'
          ? { refunded_on_conflict: value.refunded_on_conflict }
          : {}),
      });
    }
    if (row.action === 'order.upstream_manual_fulfill' && typeof value.count === 'number') {
      return JSON.stringify({ count: value.count });
    }
    if (row.action === 'withdrawals.update' && typeof value.status === 'string') {
      return JSON.stringify({
        status: value.status,
        ...(typeof value.offset_amount === 'number' ? { offset_amount: value.offset_amount } : {}),
        ...(typeof value.net_amount === 'number' ? { net_amount: value.net_amount } : {}),
      });
    }
    if (row.action === 'orders.create_or_exec.refund' && typeof value.status === 'string') {
      return JSON.stringify({
        status: value.status,
        ...(typeof value.mode === 'string' ? { mode: value.mode } : {}),
        ...(typeof value.route === 'string' ? { route: value.route } : {}),
        ...(typeof value.currency === 'string' ? { currency: value.currency } : {}),
        ...(typeof value.amount === 'number' ? { amount: value.amount } : {}),
        ...(typeof value.amount_cny === 'number' ? { amount_cny: value.amount_cny } : {}),
        ...(typeof value.restocked === 'boolean' ? { restocked: value.restocked } : {}),
      });
    }
    if (row.action === 'domains.create_or_exec.authorize' && typeof value.status === 'string') {
      return JSON.stringify({
        status: value.status,
        ...(typeof value.hostname === 'string' ? { hostname: value.hostname } : {}),
        ...(typeof value.expires_at === 'string' || value.expires_at === null
          ? { expires_at: value.expires_at }
          : {}),
      });
    }
    if (row.action === 'saas-config.update' && typeof value.credentials_updated === 'boolean') {
      return JSON.stringify({
        ...(typeof value.neutral_base_domain === 'string'
          ? { neutral_base_domain: value.neutral_base_domain }
          : {}),
        ...(typeof value.saas_cname_target === 'string'
          ? { saas_cname_target: value.saas_cname_target }
          : {}),
        ...(typeof value.agent_signup_platform_fee_pct === 'number'
          ? { agent_signup_platform_fee_pct: value.agent_signup_platform_fee_pct }
          : {}),
        ...(typeof value.agent_withdrawal_fee_pct === 'number'
          ? { agent_withdrawal_fee_pct: value.agent_withdrawal_fee_pct }
          : {}),
        credentials_updated: value.credentials_updated,
      });
    }
    if (row.action === 'saas-policy.update' && typeof value.credentials_updated === 'boolean') {
      return JSON.stringify({
        ...(typeof value.main_hostnames === 'string' ? { main_hostnames: value.main_hostnames } : {}),
        ...(typeof value.saas_allow_private_products_global === 'boolean'
          ? { saas_allow_private_products_global: value.saas_allow_private_products_global }
          : {}),
        ...(typeof value.saas_allow_own_payment_global === 'boolean'
          ? { saas_allow_own_payment_global: value.saas_allow_own_payment_global }
          : {}),
        ...(typeof value.private_product_platform_fee_pct === 'number'
          ? { private_product_platform_fee_pct: value.private_product_platform_fee_pct }
          : {}),
        ...(typeof value.neutral_base_domain === 'string'
          ? { neutral_base_domain: value.neutral_base_domain }
          : {}),
        ...(typeof value.saas_cname_target === 'string'
          ? { saas_cname_target: value.saas_cname_target }
          : {}),
        credentials_updated: value.credentials_updated,
      });
    }
    if (row.action === 'ai.update.config' && typeof value.credentials_updated === 'boolean') {
      return JSON.stringify({
        ...(typeof value.provider === 'string' ? { provider: value.provider } : {}),
        ...(typeof value.base_url === 'string' ? { base_url: value.base_url } : {}),
        ...(typeof value.model === 'string' ? { model: value.model } : {}),
        ...(typeof value.temperature === 'number' ? { temperature: value.temperature } : {}),
        ...(typeof value.has_api_key === 'boolean' ? { has_api_key: value.has_api_key } : {}),
        credentials_updated: value.credentials_updated,
      });
    }
    if (row.action === 'refund-policy.update' && typeof value.mode === 'string') {
      return JSON.stringify({ mode: value.mode });
    }
  } catch {
    // 旧日志的快照可能已经截断。无法解析时不向外提供任何快照值。
  }
  return '{}';
}

/** 构建防公式注入的审计日志 CSV 导出文本 */
export function buildAdminAuditCsv(rows: AdminAuditLogRow[]): string {
  const header = ['ID', '时间', '操作人', '角色', '动作', '目标类型', '目标ID', '摘要', '变更后快照', 'IP'];
  const lines = [
    formatCsvRow(header),
    ...rows.map((r) =>
      formatCsvRow([
        r.id,
        r.createdAt,
        r.actorEmail,
        r.actorRole,
        r.action,
        r.targetType,
        r.targetId,
        r.summary,
        r.afterJson,
        r.ip,
      ])
    ),
  ];
  return `\uFEFF${lines.join('\r\n')}`;
}
