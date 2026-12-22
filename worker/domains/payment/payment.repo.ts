import type { AsyncPaymentProvider, PaymentBizType } from '@shared/constants/enums';
import { and, asc, eq, inArray, ne, or, sql } from 'drizzle-orm';
import {
  type PaymentIntentDbRow,
  paymentIntents,
  paymentPlugins,
  siteSettings,
  tenantPaymentPlugins,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { parsePaymentPluginConfig } from '../../infra/payment-credential-storage';
import { SIMULATED_TRADE_PREFIXES } from './payment.provenance';

/** 在领取租约和扫描候选时排除历史模拟单，避免它们占满每批补偿名额。 */
export function livePaymentIntentCondition() {
  const { payloadJson, providerTradeNo } = paymentIntents;
  return and(
    sql`CASE WHEN json_valid(${payloadJson}) THEN json_type(${payloadJson}) = 'object'
        AND COALESCE(json_type(${payloadJson}, '$.sandbox_simulated'), 'false') = 'false' ELSE 0 END`,
    ...SIMULATED_TRADE_PREFIXES.map(
      (prefix) => sql`substr(${providerTradeNo}, 1, ${prefix.length}) <> ${prefix}`
    )
  );
}

export {
  claimCouponUsageByCodeAtomic,
  ensureExtendedPaymentPluginsRepo,
  findClaimedCardsByOrderNoRepo,
  findExistingUpstreamOrderForLocalNoRepo,
  hasAgentUpgradeRechargeRecordRepo,
  hasCommissionLedgerByRefRepo,
  rollbackPaymentCouponUsage,
} from './payment.fulfill.repo';
export { findOrderByNo, findProductById } from './payment.order.repo';

export type PaymentFulfillStatus = 'pending' | 'processing' | 'done' | 'failed' | 'none';

export interface PaymentIntentRow {
  id: number;
  intent_no: string;
  biz_type: PaymentBizType;
  biz_ref: string;
  user_id: number | null;
  site_agent_id: number;
  payment_owner_agent_id: number;
  settlement_mode: string;
  provider: AsyncPaymentProvider;
  currency: string;
  amount_cny: number;
  pay_amount: number;
  pay_url: string;
  qr_content: string;
  provider_trade_no: string;
  status: 'pending' | 'paid' | 'expired' | 'failed';
  fulfill_status: PaymentFulfillStatus;
  fulfill_error: string;
  fulfill_lease_token: string | null;
  fulfill_lease_until: string | null;
  payload_json: string;
  expires_at: string;
  paid_at: string | null;
  created_at: string;
  /** 仅在创建支付单时一次性下发给发起会话，不会在 GET 轮询中透出 */
  view_token?: string;
}

/** 将 Drizzle PaymentIntentDbRow 映射为既有蛇形结构 */
export function mapPaymentIntentRow(row: PaymentIntentDbRow): PaymentIntentRow {
  return {
    id: row.id,
    intent_no: row.intentNo,
    biz_type: row.bizType as PaymentBizType,
    biz_ref: row.bizRef,
    user_id: row.userId,
    site_agent_id: row.siteAgentId,
    payment_owner_agent_id: row.paymentOwnerAgentId,
    settlement_mode: row.settlementMode,
    provider: row.provider as AsyncPaymentProvider,
    currency: row.currency,
    amount_cny: row.amountCny,
    pay_amount: row.payAmount,
    pay_url: row.payUrl,
    qr_content: row.qrContent,
    provider_trade_no: row.providerTradeNo,
    status: row.status as PaymentIntentRow['status'],
    fulfill_status: (row.fulfillStatus || 'pending') as PaymentFulfillStatus,
    fulfill_error: row.fulfillError || '',
    fulfill_lease_token: row.fulfillLeaseToken,
    fulfill_lease_until: row.fulfillLeaseUntil,
    payload_json: row.payloadJson,
    expires_at: row.expiresAt,
    paid_at: row.paidAt,
    created_at: row.createdAt,
  };
}

export async function insertPaymentIntentRecord(
  db: AppDatabase,
  input: {
    intentNo: string;
    bizType: PaymentBizType;
    bizRef: string;
    userId: number | null;
    siteAgentId: number;
    paymentOwnerAgentId?: number;
    settlementMode?: string;
    provider: AsyncPaymentProvider;
    currency: string;
    amountCny: number;
    payAmount: number;
    payUrl: string;
    qrContent: string;
    providerTradeNo: string;
    payloadJson: string;
    expiresAt: string;
  }
): Promise<PaymentIntentRow | null> {
  const inserted = await db
    .insert(paymentIntents)
    .values({
      intentNo: input.intentNo,
      bizType: input.bizType,
      bizRef: input.bizRef,
      userId: input.userId,
      siteAgentId: input.siteAgentId,
      paymentOwnerAgentId: input.paymentOwnerAgentId ?? 0,
      settlementMode: input.settlementMode ?? 'platform_collect',
      provider: input.provider,
      currency: input.currency,
      amountCny: input.amountCny,
      payAmount: input.payAmount,
      payUrl: input.payUrl,
      qrContent: input.qrContent,
      providerTradeNo: input.providerTradeNo,
      status: 'pending',
      fulfillStatus: 'pending',
      fulfillError: '',
      payloadJson: input.payloadJson,
      expiresAt: input.expiresAt,
    })
    .returning();
  return inserted[0] ? mapPaymentIntentRow(inserted[0]) : null;
}

export async function findPaymentIntentByNo(
  db: AppDatabase,
  intentNo: string
): Promise<PaymentIntentRow | null> {
  const rows = await db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, intentNo)).limit(1);
  return rows[0] ? mapPaymentIntentRow(rows[0]) : null;
}

/** CAS 原子锁将支付单从 pending/expired 推进为 paid + fulfill_status='processing'（严格幂等与交易流水唯一防双花） */
export async function lockPaymentIntentPaidAtomic(
  db: AppDatabase,
  intent: PaymentIntentRow,
  providerTradeNo: string
): Promise<
  { locked: true; intent: PaymentIntentRow } | { locked: false; reason: 'changed' | 'trade_conflict' }
> {
  try {
    const updated = await db
      .update(paymentIntents)
      .set({
        status: 'paid',
        fulfillStatus: 'processing',
        fulfillError: '',
        fulfillLeaseToken: crypto.randomUUID(),
        fulfillLeaseUntil: leaseDeadline(),
        providerTradeNo,
        paidAt: sql`datetime('now')`,
      })
      .where(
        and(
          eq(paymentIntents.id, intent.id),
          eq(paymentIntents.provider, intent.provider),
          eq(paymentIntents.currency, intent.currency),
          eq(paymentIntents.payAmount, intent.pay_amount),
          eq(paymentIntents.providerTradeNo, intent.provider_trade_no),
          eq(paymentIntents.payloadJson, intent.payload_json),
          inArray(paymentIntents.status, ['pending', 'expired'])
        )
      )
      .returning();
    return updated[0]
      ? { locked: true, intent: mapPaymentIntentRow(updated[0]) }
      : { locked: false, reason: 'changed' };
  } catch (err) {
    if (isPaymentUniqueConflict(err, 'uq_payment_intents_provider_trade', 'provider_trade_no')) {
      return { locked: false, reason: 'trade_conflict' };
    }
    throw err;
  }
}

export function isPaymentUniqueConflict(error: unknown, indexName: string, columnName: string): boolean {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (
      cause.message.includes(indexName) ||
      cause.message.includes(
        `UNIQUE constraint failed: payment_intents.provider, payment_intents.${columnName}`
      )
    ) {
      return true;
    }
  }
  return false;
}

const leaseDeadline = () => sql`datetime('now', '+2 minutes')`;

function recoverableFulfillment() {
  return and(
    ne(paymentIntents.fulfillStatus, 'done'),
    or(
      inArray(paymentIntents.fulfillStatus, ['pending', 'failed']),
      and(
        eq(paymentIntents.fulfillStatus, 'processing'),
        sql`(${paymentIntents.fulfillLeaseUntil} IS NULL OR ${paymentIntents.fulfillLeaseUntil} <= datetime('now'))`
      )
    )
  );
}

/** 补偿任务/重试回调抢占未履约完成的已付款支付单（failed/pending 或 processing 超 2 分钟） */
export async function claimPaidIntentForFulfillRetryAtomic(
  db: AppDatabase,
  intentNo: string,
  allowSandbox = false
): Promise<PaymentIntentRow | null> {
  const updated = await db
    .update(paymentIntents)
    .set({
      fulfillStatus: 'processing',
      fulfillError: '',
      fulfillLeaseToken: crypto.randomUUID(),
      fulfillLeaseUntil: leaseDeadline(),
    })
    .where(
      and(
        eq(paymentIntents.intentNo, intentNo),
        eq(paymentIntents.status, 'paid'),
        recoverableFulfillment(),
        allowSandbox ? undefined : livePaymentIntentCondition()
      )
    )
    .returning();
  return updated[0] ? mapPaymentIntentRow(updated[0]) : null;
}

export interface PaymentFulfillLease {
  intentNo: string;
  token: string;
}

function ownsFulfillLease(intentNo: string, token: string | null) {
  return and(
    eq(paymentIntents.intentNo, intentNo),
    eq(paymentIntents.status, 'paid'),
    eq(paymentIntents.fulfillStatus, 'processing'),
    eq(paymentIntents.fulfillLeaseToken, token ?? ''),
    sql`${paymentIntents.fulfillLeaseUntil} > datetime('now')`
  );
}

/** 将租约条件写入同一条业务变更语句，避免租约检查与写入之间出现接管窗口。 */
export function paymentFulfillLeaseGuard(lease: PaymentFulfillLease | undefined) {
  return lease
    ? sql`EXISTS (SELECT 1 FROM payment_intents WHERE ${ownsFulfillLease(lease.intentNo, lease.token)})`
    : undefined;
}

export async function renewPaymentFulfillLease(
  db: AppDatabase,
  lease: PaymentFulfillLease
): Promise<boolean> {
  const updated = await db
    .update(paymentIntents)
    .set({ fulfillLeaseUntil: leaseDeadline() })
    .where(ownsFulfillLease(lease.intentNo, lease.token))
    .returning({ id: paymentIntents.id });
  return updated.length === 1;
}

export async function markIntentFulfillDoneRepo(
  db: AppDatabase,
  intentNo: string,
  token: string | null
): Promise<boolean> {
  const updated = await db
    .update(paymentIntents)
    .set({ fulfillStatus: 'done', fulfillError: '', fulfillLeaseToken: null, fulfillLeaseUntil: null })
    .where(ownsFulfillLease(intentNo, token))
    .returning({ id: paymentIntents.id });
  return updated.length === 1;
}

export async function markIntentFulfillFailedRepo(
  db: AppDatabase,
  intentNo: string,
  token: string | null,
  errorMsg: string
): Promise<boolean> {
  const updated = await db
    .update(paymentIntents)
    .set({
      fulfillStatus: 'failed',
      fulfillError: errorMsg.slice(0, 300),
      fulfillLeaseToken: null,
      fulfillLeaseUntil: null,
    })
    .where(ownsFulfillLease(intentNo, token))
    .returning({ id: paymentIntents.id });
  return updated.length === 1;
}

/** 扫描需要补偿履约的已支付支付单（异步支付已付但未履约的漏单补偿） */
export async function listRecoverablePaidIntentsRepo(
  db: AppDatabase,
  limit = 30,
  allowSandbox = false
): Promise<PaymentIntentRow[]> {
  const rows = await db
    .select()
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.status, 'paid'),
        recoverableFulfillment(),
        allowSandbox ? undefined : livePaymentIntentCondition()
      )
    )
    .orderBy(asc(paymentIntents.id))
    .limit(limit);
  return rows.map(mapPaymentIntentRow);
}

/** 批量读取实时汇率缓存键值 */
export async function loadFxSettingsRepo(db: AppDatabase, keys: string[]) {
  return db
    .select({ key: siteSettings.key, value: siteSettings.value })
    .from(siteSettings)
    .where(inArray(siteSettings.key, keys));
}

/** 原子批处理写入实时汇率与更新时间戳（避免并发读到半截更新的旧时间戳配新汇率） */
export async function saveFxSettingsBatchRepo(
  db: AppDatabase,
  entries: Array<[string, string]>
): Promise<void> {
  if (entries.length === 0) return;
  const stmts = entries.map(([key, value]) =>
    db
      .insert(siteSettings)
      .values({ key, value })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value, updatedAt: sql`datetime('now')` },
      })
  );
  const [first, ...rest] = stmts;
  await db.batch([first, ...rest]);
}

/** 读取主站或分站已存储的支付插件开关与配置 */
export async function loadStoredPaymentPluginConfigRepo(
  db: AppDatabase,
  pluginId: string,
  ownerAgentId = 0
): Promise<{ enabled: boolean; config: Record<string, unknown> }> {
  if (ownerAgentId > 0) {
    const tRows = await db
      .select({ enabled: tenantPaymentPlugins.enabled, configJson: tenantPaymentPlugins.configJson })
      .from(tenantPaymentPlugins)
      .where(
        and(eq(tenantPaymentPlugins.ownerAgentId, ownerAgentId), eq(tenantPaymentPlugins.pluginId, pluginId))
      )
      .limit(1);
    const tRow = tRows[0];
    return {
      enabled: tRow?.enabled === 1,
      config: tRow ? parsePaymentPluginConfig(tRow.configJson) : {},
    };
  }
  const rows = await db
    .select({ enabled: paymentPlugins.enabled, configJson: paymentPlugins.configJson })
    .from(paymentPlugins)
    .where(eq(paymentPlugins.id, pluginId))
    .limit(1);
  const row = rows[0];
  return {
    enabled: row?.enabled === 1,
    config: row ? parsePaymentPluginConfig(row.configJson) : {},
  };
}
