import { paymentPluginSecretFields } from '@shared/domain/payment-plugin-settings';
import type { MiddlewareHandler } from 'hono';
import type { AppBindings } from '../env';
import { recordAdminAudit, resolveAdminRouteAuditMeta } from '../infra/audit';
import { getClientIp } from '../infra/security';

const WRITE_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const SENSITIVE_CARD_EXPORT_PATH = /^\/api\/admin\/products\/\d+\/cards\/export\/?$/;
const SENSITIVE_CARD_LOOKUP_PATH = /^\/api\/admin\/cards\/lookup\/?$/;
const SENSITIVE_AUDIT_CSV_PATH = /^\/api\/admin\/audit-logs\/csv\/?$/;
const SENSITIVE_FINANCE_CSV_PATH = /^\/api\/admin\/finance\/reconciliation\/csv\/?$/;
const BODY_SNAPSHOT_PUT_PATTERNS = [
  /^\/api\/admin\/payment-plugins\/[^/]+\/?$/,
  /^\/api\/admin\/oauth\/config\/?$/,
  /^\/api\/admin\/mail-config\/?$/,
  /^\/api\/admin\/ai\/config\/?$/,
  /^\/api\/admin\/agents\/\d+\/?$/,
  /^\/api\/admin\/saas-(config|policy)\/?$/,
  /^\/api\/admin\/refund-policy\/?$/,
];

/** 已在业务 Service 内部写入富前后快照审计日志的端点，中间件跳过重复空日志写入 */
const SERVICE_AUDITED_WRITE_PATTERNS: Array<{ method: string; pattern: RegExp }> = [
  { method: 'POST', pattern: /^\/api\/admin\/members\/\d+\/adjust-balance\/?$/ },
  { method: 'POST', pattern: /^\/api\/admin\/members\/\d+\/revoke-sessions\/?$/ },
  { method: 'PUT', pattern: /^\/api\/admin\/members\/\d+\/(status|password)\/?$/ },
  { method: 'DELETE', pattern: /^\/api\/admin\/members\/\d+\/?$/ },
  { method: 'POST', pattern: /^\/api\/admin\/orders\/[^/]+\/(approve-risk|manual-confirm)\/?$/ },
  { method: 'PUT', pattern: /^\/api\/admin\/notify-config\/?$/ },
  { method: 'POST', pattern: /^\/api\/admin\/webhooks\/?$/ },
  { method: 'PUT', pattern: /^\/api\/admin\/webhooks\/\d+\/?$/ },
  { method: 'DELETE', pattern: /^\/api\/admin\/webhooks\/\d+\/?$/ },
  { method: 'PUT', pattern: /^\/api\/admin\/risk\/config\/?$/ },
  { method: 'POST', pattern: /^\/api\/admin\/risk\/(emergency|ip-blacklist)\/?$/ },
  { method: 'DELETE', pattern: /^\/api\/admin\/risk\/ip-blacklist\/\d+\/?$/ },
  { method: 'PUT', pattern: /^\/api\/admin\/tickets\/\d+\/status\/?$/ },
  { method: 'POST', pattern: /^\/api\/admin\/upstreams\/tickets\/\d+\/replace-via-upstream\/?$/ },
];

function auditSnapshot(
  action: string,
  targetId: string,
  body: Record<string, unknown>,
  result: Record<string, unknown>
): Record<string, unknown> {
  if (action === 'payment-plugins.update') {
    const pluginSecrets =
      targetId && Object.hasOwn(paymentPluginSecretFields, targetId)
        ? paymentPluginSecretFields[targetId]
        : [];
    const config = body.config;
    const credentialsUpdated =
      pluginSecrets.length > 0 &&
      config !== null &&
      typeof config === 'object' &&
      Object.entries(config).some(
        ([key, value]) => pluginSecrets.includes(key) && typeof value === 'string' && value.trim() !== ''
      );
    return {
      ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
      credentials_updated: credentialsUpdated,
    };
  }
  if (action === 'upstreams.create_or_exec.manual-fulfill' && typeof result.count === 'number') {
    return { count: result.count };
  }
  if (
    (action === 'agent-tiers.create_or_exec' || action === 'agent-tiers.update') &&
    typeof result.loss_discount_rate === 'number' &&
    typeof result.loss_cost_version === 'string' &&
    /^[a-f0-9]{64}$/.test(result.loss_cost_version)
  ) {
    return { loss_discount_rate: result.loss_discount_rate, loss_cost_version: result.loss_cost_version };
  }
  if ((action === '2fa.enable' || action === '2fa.disable') && typeof result.enabled === 'boolean') {
    return { enabled: result.enabled };
  }
  if (action === 'products.export_cards' && typeof result.exported_count === 'number') {
    return { exported_count: result.exported_count };
  }
  if (
    (action === 'audit-logs.export_csv' || action === 'finance.export_reconciliation_csv') &&
    typeof result.exported_rows === 'number'
  ) {
    return { exported_rows: result.exported_rows };
  }
  if (action === 'cards.lookup' && typeof result.matched_count === 'number') {
    return {
      matched_count: result.matched_count,
      ...(typeof result.query_length === 'number' ? { query_length: result.query_length } : {}),
    };
  }
  if (action === 'oauth.update.config') {
    const rawProviders =
      body.providers && typeof body.providers === 'object' ? (body.providers as Record<string, unknown>) : {};
    const credentialsUpdated = Object.values(rawProviders).some((entry) => {
      if (!entry || typeof entry !== 'object') return false;
      const item = entry as Record<string, unknown>;
      return (
        (typeof item.client_secret === 'string' && item.client_secret.trim() !== '') ||
        item.clear_secret === true
      );
    });
    const enabledProviders = Array.isArray(result.providers)
      ? result.providers
          .filter(
            (p): p is { provider: string; enabled: boolean } =>
              Boolean(p && typeof p === 'object') &&
              (p as Record<string, unknown>).enabled === true &&
              typeof (p as Record<string, unknown>).provider === 'string'
          )
          .map((p) => p.provider)
          .slice(0, 12)
      : [];
    return {
      callback_base_url_configured:
        typeof result.callback_base_url === 'string' && result.callback_base_url.trim().length > 0,
      enabled_providers: enabledProviders,
      credentials_updated: credentialsUpdated,
    };
  }
  if (action === 'mail-config.update') {
    const cfg =
      result.config && typeof result.config === 'object'
        ? (result.config as Record<string, unknown>)
        : result;
    const provider =
      typeof cfg.provider === 'string'
        ? cfg.provider
        : typeof body.provider === 'string'
          ? body.provider
          : undefined;
    const enabled =
      typeof cfg.enabled === 'boolean'
        ? cfg.enabled
        : typeof body.enabled === 'boolean'
          ? body.enabled
          : undefined;
    const credentialsUpdated =
      (typeof body.api_key === 'string' && body.api_key.trim() !== '') || body.clear_api_key === true;
    return {
      ...(provider ? { provider } : {}),
      ...(enabled !== undefined ? { enabled } : {}),
      credentials_updated: credentialsUpdated,
    };
  }
  if (action === 'agents.update') {
    return {
      ...(typeof body.status === 'string' ? { status: body.status } : {}),
      ...(typeof body.tier_id === 'number' ? { tier_id: body.tier_id } : {}),
      ...(typeof body.commission_rate === 'number' ? { commission_rate: body.commission_rate } : {}),
      ...(typeof body.markup_percent === 'number' ? { markup_percent: body.markup_percent } : {}),
      ...(body.allow_private_products_override === null ||
      typeof body.allow_private_products_override === 'number'
        ? { allow_private_products_override: body.allow_private_products_override }
        : {}),
      ...(body.allow_own_payment_override === null || typeof body.allow_own_payment_override === 'number'
        ? { allow_own_payment_override: body.allow_own_payment_override }
        : {}),
    };
  }
  if (action === 'withdrawals.update' && typeof result.status === 'string') {
    return {
      status: result.status,
      ...(typeof result.offset_amount === 'number' ? { offset_amount: result.offset_amount } : {}),
      ...(typeof result.net_amount === 'number' ? { net_amount: result.net_amount } : {}),
    };
  }
  if (action === 'orders.create_or_exec.refund') {
    const refund =
      result.refund && typeof result.refund === 'object' ? (result.refund as Record<string, unknown>) : null;
    if (refund && typeof refund.status === 'string') {
      return {
        status: refund.status,
        ...(typeof refund.mode === 'string' ? { mode: refund.mode } : {}),
        ...(typeof refund.route === 'string' ? { route: refund.route } : {}),
        ...(typeof refund.currency === 'string' ? { currency: refund.currency } : {}),
        ...(typeof refund.amount === 'number' ? { amount: refund.amount } : {}),
        ...(typeof refund.amountCny === 'number' ? { amount_cny: refund.amountCny } : {}),
        ...(typeof result.restocked === 'boolean' ? { restocked: result.restocked } : {}),
      };
    }
  }
  if (action === 'domains.create_or_exec.authorize' && typeof result.status === 'string') {
    const domain =
      result.domain && typeof result.domain === 'object' ? (result.domain as Record<string, unknown>) : null;
    return {
      status: result.status,
      ...(domain && typeof domain.hostname === 'string' ? { hostname: domain.hostname } : {}),
      ...(domain && (typeof domain.expires_at === 'string' || domain.expires_at === null)
        ? { expires_at: domain.expires_at }
        : {}),
    };
  }
  if (action === 'saas-config.update') {
    const credentialsUpdated =
      (typeof body.cf_saas_api_token === 'string' && body.cf_saas_api_token.trim() !== '') ||
      body.clear_cf_token === true;
    return {
      ...(typeof body.neutral_base_domain === 'string'
        ? { neutral_base_domain: body.neutral_base_domain.trim() }
        : {}),
      ...(typeof body.saas_cname_target === 'string'
        ? { saas_cname_target: body.saas_cname_target.trim() }
        : {}),
      ...(typeof body.agent_signup_platform_fee_pct === 'number'
        ? { agent_signup_platform_fee_pct: body.agent_signup_platform_fee_pct }
        : {}),
      ...(typeof body.agent_withdrawal_fee_pct === 'number'
        ? { agent_withdrawal_fee_pct: body.agent_withdrawal_fee_pct }
        : {}),
      credentials_updated: credentialsUpdated,
    };
  }
  if (action === 'saas-policy.update') {
    const credentialsUpdated =
      (typeof body.cf_saas_api_token === 'string' && body.cf_saas_api_token.trim() !== '') ||
      body.clear_cf_saas_token === true;
    return {
      ...(typeof result.main_hostnames === 'string' ? { main_hostnames: result.main_hostnames } : {}),
      ...(typeof result.saas_allow_private_products_global === 'boolean'
        ? { saas_allow_private_products_global: result.saas_allow_private_products_global }
        : {}),
      ...(typeof result.saas_allow_own_payment_global === 'boolean'
        ? { saas_allow_own_payment_global: result.saas_allow_own_payment_global }
        : {}),
      ...(typeof result.private_product_platform_fee_pct === 'number'
        ? { private_product_platform_fee_pct: result.private_product_platform_fee_pct }
        : {}),
      ...(typeof result.neutral_base_domain === 'string'
        ? { neutral_base_domain: result.neutral_base_domain }
        : {}),
      ...(typeof result.saas_cname_target === 'string'
        ? { saas_cname_target: result.saas_cname_target }
        : {}),
      credentials_updated: credentialsUpdated,
    };
  }
  if (action === 'ai.update.config') {
    const cfg =
      result.config && typeof result.config === 'object' ? (result.config as Record<string, unknown>) : {};
    const credentialsUpdated =
      (typeof body.api_key === 'string' && body.api_key.trim() !== '') || body.clear_api_key === true;
    return {
      ...(typeof cfg.provider === 'string' ? { provider: cfg.provider } : {}),
      ...(typeof cfg.base_url === 'string' ? { base_url: cfg.base_url } : {}),
      ...(typeof cfg.model === 'string' ? { model: cfg.model } : {}),
      ...(typeof cfg.temperature === 'number' ? { temperature: cfg.temperature } : {}),
      ...(typeof cfg.has_api_key === 'boolean' ? { has_api_key: cfg.has_api_key } : {}),
      credentials_updated: credentialsUpdated,
    };
  }
  if (action === 'refund-policy.update') {
    const mode =
      typeof result.mode === 'string' ? result.mode : typeof body.mode === 'string' ? body.mode : undefined;
    return mode ? { mode } : {};
  }
  return {};
}

/** 按 RFC 4180 引号规则统计 CSV 逻辑数据行数（排除首行表头，兼容带换行的引用字段） */
function countCsvDataRows(csvText: string): number {
  const clean = csvText.replace(/^\uFEFF/, '');
  if (!clean.trim()) return 0;
  let logicalRows = 0;
  let inQuotes = false;
  let hasFieldContent = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          i += 1;
        } else {
          inQuotes = false;
        }
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      hasFieldContent = true;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && clean[i + 1] === '\n') i += 1;
      if (hasFieldContent) {
        logicalRows += 1;
        hasFieldContent = false;
      }
      continue;
    }
    if (ch !== ' ' && ch !== '\t') hasFieldContent = true;
  }
  if (hasFieldContent) logicalRows += 1;
  return Math.max(0, logicalRows - 1);
}

/**
 * 运营总控敏感操作全量自动审计中间件：
 * 成功的总控写请求与高敏明文卡密导出请求仅记录操作信息和显式允许的字段。
 */
export function createAdminAuditMiddleware(): MiddlewareHandler<AppBindings> {
  return async (c, next) => {
    const method = c.req.method.toUpperCase();
    const url = new URL(c.req.url);
    const isSensitiveExport = method === 'GET' && SENSITIVE_CARD_EXPORT_PATH.test(url.pathname);
    const isSensitiveLookup = method === 'GET' && SENSITIVE_CARD_LOOKUP_PATH.test(url.pathname);
    const isSensitiveCsvExport =
      method === 'GET' &&
      (SENSITIVE_AUDIT_CSV_PATH.test(url.pathname) || SENSITIVE_FINANCE_CSV_PATH.test(url.pathname));
    if (!WRITE_METHODS.has(method) && !isSensitiveExport && !isSensitiveLookup && !isSensitiveCsvExport) {
      await next();
      return;
    }

    let parsedBody: Record<string, unknown> = {};
    if (method === 'PUT' && BODY_SNAPSHOT_PUT_PATTERNS.some((pattern) => pattern.test(url.pathname))) {
      try {
        const cloned = c.req.raw.clone();
        const text = await cloned.text();
        if (text.trim().startsWith('{')) {
          parsedBody = JSON.parse(text) as Record<string, unknown>;
        }
      } catch {
        // 非 JSON Body 保持空对象记录
      }
    }

    await next();

    if (!c.res || c.res.status >= 400) return;

    const user = c.get('user');
    if (user?.role !== 'admin') return;

    if (
      SERVICE_AUDITED_WRITE_PATTERNS.some((item) => item.method === method && item.pattern.test(url.pathname))
    ) {
      return;
    }

    let resData: Record<string, unknown> = {};
    try {
      const contentType = c.res.headers.get('Content-Type') || '';
      if (isSensitiveExport) {
        const text = await c.res.clone().text();
        const exportedCount = text ? text.split(/\r?\n/).filter((line) => line.trim().length > 0).length : 0;
        resData = { exported_count: exportedCount };
      } else if (isSensitiveCsvExport) {
        const text = await c.res.clone().text();
        resData = { exported_rows: countCsvDataRows(text) };
      } else if (isSensitiveLookup && contentType.includes('application/json')) {
        const json = (await c.res.clone().json()) as { matches?: unknown[] };
        const matchedCount = Array.isArray(json?.matches) ? json.matches.length : 0;
        const queryLength = (url.searchParams.get('q') || '').trim().length;
        resData = { matched_count: matchedCount, query_length: queryLength };
      } else if (contentType.includes('application/json')) {
        const json = (await c.res.clone().json()) as Record<string, unknown>;
        if (json && typeof json === 'object') resData = json;
      }
    } catch {
      // 忽略非 JSON 响应体
    }

    const meta = resolveAdminRouteAuditMeta(method, url.pathname);
    const responseId = resData.id ?? resData.order_no;
    const targetId =
      meta.targetId ||
      (typeof responseId === 'number'
        ? String(responseId)
        : typeof responseId === 'string' && responseId.trim()
          ? responseId.trim()
          : '');
    await recordAdminAudit(
      c.get('db'),
      {
        actorUserId: user.id,
        actorEmail: user.email,
        actorRole: user.role,
        ip: getClientIp(c.req.raw, c.env),
        userAgent: c.req.header('User-Agent') || '',
        requestId: c.get('requestId'),
      },
      {
        action: meta.action,
        targetType: meta.targetType,
        targetId,
        summary: `执行管理操作 ${meta.action}${targetId ? ` (#${targetId})` : ''}`,
        after: auditSnapshot(meta.action, targetId, parsedBody, resData),
      }
    );
  };
}
