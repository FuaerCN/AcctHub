import {
  parsePaymentFeeRatePct,
  paymentPluginPublicFields,
  paymentPluginSecretFields,
} from '@shared/domain/payment-plugin-settings';
import type { Env } from '../../env';
import { type AppDatabase, createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import {
  parsePaymentPluginConfig,
  sealPaymentPluginCredential,
} from '../../infra/payment-credential-storage';
import { bumpEdgeCacheVersion } from '../../infra/security';
import type { ActiveAgentContext } from '../agent/agent.guard';
import {
  findTenantPaymentPluginRepo,
  isTenantPaymentPluginEnabledRepo,
  listEnabledTenantPaymentPluginsRepo,
  listTenantPaymentPluginsRepo,
  upsertTenantPaymentPluginRepo,
} from './payment.order.repo';

const TENANT_SUPPORTED_PLUGINS = [
  { id: 'epay', name: '易支付网关（直收）', description: '分站自有易支付商户直收（支付宝/微信）' },
  { id: 'alipay_f2f', name: '支付宝当面付（直收）', description: '分站自有支付宝当面付扫码直收' },
  { id: 'stripe', name: 'Stripe 国际卡（直收）', description: '分站自有 Stripe Checkout 直收' },
  { id: 'usdt_trc20', name: 'USDT-TRC20（直收）', description: '分站自有 TRC20 收款地址链上直收' },
] as const;

function assertOwnPaymentAllowed(ctx: ActiveAgentContext): void {
  if (!ctx.tenant.capabilities?.allow_own_payment) {
    throw Errors.forbidden('当前分站尚未获平台授权开通「自有收款渠道」功能');
  }
}

export async function listAgentPaymentPlugins(env: Env, ctx: ActiveAgentContext) {
  assertOwnPaymentAllowed(ctx);
  const db = createDb(env.DB);
  const rows = await listTenantPaymentPluginsRepo(db, ctx.agent.id);
  const byId = new Map(rows.map((r) => [r.pluginId, r]));

  return {
    plugins: TENANT_SUPPORTED_PLUGINS.map((meta) => {
      const row = byId.get(meta.id);
      const config = parsePaymentPluginConfig(row?.configJson || '{}');
      const publicFields = paymentPluginPublicFields[meta.id] || [];
      const secretFields = paymentPluginSecretFields[meta.id] || [];
      return {
        id: meta.id,
        name: meta.name,
        description: meta.description,
        enabled: row?.enabled ?? 0,
        config_json: JSON.stringify(
          Object.fromEntries(
            publicFields.map((field) => [
              field,
              ['string', 'number', 'boolean'].includes(typeof config[field]) ? config[field] : '',
            ])
          )
        ),
        secrets_configured: Object.fromEntries(
          secretFields.map((field) => [
            field,
            typeof config[field] === 'string' && Boolean(config[field].trim()),
          ])
        ),
        updated_at: row?.updatedAt || '',
      };
    }),
  };
}

export async function updateAgentPaymentPlugin(
  env: Env,
  ctx: ActiveAgentContext,
  pluginId: string,
  body: { enabled?: boolean; config?: Record<string, unknown> }
) {
  assertOwnPaymentAllowed(ctx);
  if (!TENANT_SUPPORTED_PLUGINS.some((p) => p.id === pluginId)) {
    throw Errors.validation(`不支持的分站自有收款通道：${pluginId}`);
  }
  const db = createDb(env.DB);
  const existingRow = await findTenantPaymentPluginRepo(db, ctx.agent.id, pluginId);

  const prevCfg = parsePaymentPluginConfig(existingRow?.configJson || '{}');
  const nextCfg: Record<string, unknown> = { ...prevCfg };
  const secretFields = paymentPluginSecretFields[pluginId] || [];
  if (body.config && typeof body.config === 'object') {
    for (const [k, v] of Object.entries(body.config)) {
      if (v === undefined || v === null) continue;
      if (secretFields.includes(k)) {
        const strVal = typeof v === 'string' ? v.trim() : '';
        if (!strVal) continue;
        nextCfg[k] = await sealPaymentPluginCredential(env, pluginId, k, strVal);
        continue;
      }
      nextCfg[k] = v;
    }
  }
  const enabledVal = body.enabled !== undefined ? (body.enabled ? 1 : 0) : (existingRow?.enabled ?? 0);

  await upsertTenantPaymentPluginRepo(db, {
    ownerAgentId: ctx.agent.id,
    pluginId,
    enabled: enabledVal,
    configJson: JSON.stringify(nextCfg),
  });
  bumpEdgeCacheVersion({ scope: 'bootstrap', tenantAgentId: ctx.agent.id });

  return { ok: true };
}

/** 列出指定分站当前已启用的自有收款通道（用于前台展示，含公开买家手续费率） */
export async function listEnabledTenantPaymentMethods(db: AppDatabase, agentId: number) {
  const rows = await listEnabledTenantPaymentPluginsRepo(db, agentId);
  const byId = new Map(rows.map((r) => [r.pluginId, r.configJson]));
  return TENANT_SUPPORTED_PLUGINS.filter((m) => byId.has(m.id)).map((m) => ({
    id: m.id,
    name: m.name.replace('（直收）', ''),
    description: m.description,
    enabled: 1,
    is_tenant_own: true,
    fee_rate_pct: parsePaymentFeeRatePct(byId.get(m.id)),
  }));
}

export async function isTenantPaymentPluginEnabled(
  db: AppDatabase,
  agentId: number,
  pluginId: string
): Promise<boolean> {
  return isTenantPaymentPluginEnabledRepo(db, agentId, pluginId);
}
