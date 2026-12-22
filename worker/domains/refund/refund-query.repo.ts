import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  type OrderRefund,
  orderRefunds,
  orders,
  paymentIntents,
  type RefundMode,
  refundPolicies,
} from '../../db/schema/index';
import { createDb } from '../../infra/db';

const refundPollBatchSize = 6;
const refundPollLeaseSeconds = 120;

export function refundPollLeaseGuard(token: string) {
  return and(
    eq(orderRefunds.completionToken, token),
    sql`${orderRefunds.updatedAt} > datetime('now', ${`-${refundPollLeaseSeconds} seconds`})`
  );
}

/** 根据订单号查询目标订单（供退款域使用）。 */
export async function findRefundTargetOrderRepo(d1: D1Database, orderNo: string) {
  return createDb(d1).select().from(orders).where(eq(orders.orderNo, orderNo)).get();
}

/** 根据支付单号查询关联支付记录（供退款域使用）。 */
export async function findRefundPaymentIntentRepo(d1: D1Database, intentNo: string) {
  return createDb(d1).select().from(paymentIntents).where(eq(paymentIntents.intentNo, intentNo)).get();
}

/** 保存全局全站退款策略（manual / automatic）。 */
export async function upsertRefundPolicyRepo(d1: D1Database, mode: RefundMode) {
  await createDb(d1).insert(refundPolicies).values({ siteAgentId: 0, mode }).onConflictDoUpdate({
    target: refundPolicies.siteAgentId,
    set: { mode },
  });
}

/** 最久未查询的事件先认领。进程中断后，后续任务可接管过期租约。 */
export async function claimRefundPollBatch(d1: D1Database, token: string) {
  const db = createDb(d1);
  const dueSubquery = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(
      and(
        eq(orderRefunds.mode, 'automatic'),
        eq(orderRefunds.route, 'original_payment'),
        eq(orderRefunds.provider, 'stripe'),
        inArray(orderRefunds.status, ['submitting', 'pending', 'unknown']),
        sql`${orderRefunds.updatedAt} <= datetime('now', ${`-${refundPollLeaseSeconds} seconds`})`
      )
    )
    .orderBy(orderRefunds.updatedAt, orderRefunds.orderNo)
    .limit(refundPollBatchSize);

  return db
    .update(orderRefunds)
    .set({ completionToken: token, updatedAt: sql`datetime('now')` })
    .where(inArray(orderRefunds.orderNo, dueSubquery))
    .returning();
}

export async function releaseRefundPollLease(d1: D1Database, orderNo: string, token: string) {
  await createDb(d1)
    .update(orderRefunds)
    .set({ completionToken: null })
    .where(and(eq(orderRefunds.orderNo, orderNo), eq(orderRefunds.completionToken, token)));
}

export async function readOrderRefund(d1: D1Database, orderNo: string) {
  const [row] = await createDb(d1).select().from(orderRefunds).where(eq(orderRefunds.orderNo, orderNo));
  return row;
}

export async function readRefundMode(d1: D1Database) {
  const [row] = await createDb(d1).select().from(refundPolicies).where(eq(refundPolicies.siteAgentId, 0));
  return row?.mode ?? 'manual';
}

export async function updateProviderRefund(
  d1: D1Database,
  event: OrderRefund,
  status: 'submitting' | 'manual_required' | 'pending' | 'unknown' | 'failed',
  providerRefundId?: string,
  pollLease?: string
) {
  const [row] = await createDb(d1)
    .update(orderRefunds)
    .set({
      status,
      providerRefundId: providerRefundId ?? event.providerRefundId,
      updatedAt: sql`datetime('now')`,
      completionToken: null,
    })
    .where(
      and(
        eq(orderRefunds.orderNo, event.orderNo),
        eq(orderRefunds.status, event.status),
        event.providerRefundId === null
          ? isNull(orderRefunds.providerRefundId)
          : eq(orderRefunds.providerRefundId, event.providerRefundId),
        pollLease ? refundPollLeaseGuard(pollLease) : undefined
      )
    )
    .returning();
  return row;
}
