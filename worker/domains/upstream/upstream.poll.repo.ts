import { and, asc, desc, eq, inArray, lt, or, type SQL, sql } from 'drizzle-orm';
import { orders, upstreamOrders, upstreamSources } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export function noOtherActiveOrderPurchase(orderNo: string | SQL, purchaseId: number | SQL) {
  return sql`NOT EXISTS (
    SELECT 1 FROM upstream_orders AS current_attempt
    WHERE current_attempt.local_order_no = ${orderNo}
      AND current_attempt.purpose IN ('order_fulfill', 'manual_retry')
      AND (current_attempt.id > ${purchaseId} OR current_attempt.status != 'failed')
  )`;
}

/** 轮询未结束的采购，以及已落库但尚未更新本地订单的采购结果。 */
export async function listPendingUpstreamOrderIdsRepo(db: AppDatabase, limit = 25): Promise<number[]> {
  const noOtherAttempt = noOtherActiveOrderPurchase(
    sql`${upstreamOrders.localOrderNo}`,
    sql`${upstreamOrders.id}`
  );
  const [pendingRows, timeoutUnknownRows, unsyncedSettledRows] = await Promise.all([
    db
      .select({ id: upstreamOrders.id, updatedAt: upstreamOrders.updatedAt })
      .from(upstreamOrders)
      .where(and(eq(upstreamOrders.status, 'pending'), lt(upstreamOrders.retryCount, 30)))
      .orderBy(asc(upstreamOrders.updatedAt), asc(upstreamOrders.id))
      .limit(limit),
    db
      .select({ id: upstreamOrders.id, updatedAt: upstreamOrders.updatedAt })
      .from(upstreamOrders)
      .where(and(eq(upstreamOrders.status, 'timeout_unknown'), lt(upstreamOrders.retryCount, 30)))
      .orderBy(asc(upstreamOrders.updatedAt), asc(upstreamOrders.id))
      .limit(limit),
    db
      .select({ id: upstreamOrders.id, updatedAt: upstreamOrders.updatedAt })
      .from(upstreamOrders)
      .where(
        and(
          inArray(
            upstreamOrders.localOrderNo,
            db.select({ orderNo: orders.orderNo }).from(orders).where(eq(orders.status, 'upstream_pending'))
          ),
          inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry']),
          or(eq(upstreamOrders.status, 'succeeded'), and(eq(upstreamOrders.status, 'failed'), noOtherAttempt))
        )
      )
      .limit(limit),
  ]);

  const merged = new Map<number, string>();
  for (const row of [...pendingRows, ...timeoutUnknownRows, ...unsyncedSettledRows]) {
    if (!merged.has(row.id)) {
      merged.set(row.id, row.updatedAt);
    }
  }
  return Array.from(merged.entries())
    .sort((a, b) => (a[1] === b[1] ? a[0] - b[0] : a[1].localeCompare(b[1])))
    .slice(0, limit)
    .map(([id]) => id);
}

export async function listUpstreamOrdersLedgerRepo(db: AppDatabase, limit = 100) {
  const rows = await db
    .select({
      uo: upstreamOrders,
      localTotalAmount: orders.totalAmount,
      localCommission: orders.commissionAmount,
      localProductTitle: orders.productTitle,
      localContactEmail: orders.contactEmail,
      localOrderStatus: orders.status,
    })
    .from(upstreamOrders)
    .leftJoin(orders, eq(orders.orderNo, upstreamOrders.localOrderNo))
    .orderBy(desc(upstreamOrders.id))
    .limit(limit);

  return rows.map(
    ({ uo, localTotalAmount, localCommission, localProductTitle, localContactEmail, localOrderStatus }) => ({
      id: uo.id,
      local_order_no: uo.localOrderNo,
      attempt_no: uo.attemptNo,
      idempotency_out_trade_no: uo.idempotencyOutTradeNo,
      source_id: uo.sourceId,
      source_name: uo.sourceName,
      binding_id: uo.bindingId,
      product_id: uo.productId,
      spec_id: uo.specId,
      upstream_item_id: uo.upstreamItemId,
      upstream_spec_id: uo.upstreamSpecId,
      quantity: uo.quantity,
      upstream_order_no: uo.upstreamOrderNo,
      upstream_cost: uo.upstreamCost,
      status: uo.status,
      purpose: uo.purpose,
      error_message: uo.errorMessage,
      created_at: uo.createdAt,
      updated_at: uo.updatedAt,
      local_total_amount: localTotalAmount,
      local_commission: localCommission,
      local_product_title: localProductTitle,
      local_contact_email: localContactEmail,
      local_order_status: localOrderStatus,
    })
  );
}

export async function listExceptionOrdersRepo(db: AppDatabase, limit = 80) {
  const rows = await db
    .select({
      o: orders,
      upstreamSourceName: upstreamSources.name,
    })
    .from(orders)
    .leftJoin(upstreamSources, eq(upstreamSources.id, orders.upstreamSourceId))
    .where(inArray(orders.status, ['upstream_pending', 'fulfillment_failed']))
    .orderBy(desc(orders.id))
    .limit(limit);

  return rows.map(({ o, upstreamSourceName }) => ({
    id: o.id,
    order_no: o.orderNo,
    user_id: o.userId,
    agent_id: o.agentId,
    tenant_slug: o.tenantSlug,
    contact_email: o.contactEmail,
    product_id: o.productId,
    product_title: o.productTitle,
    spec_id: o.specId,
    spec_name: o.specName,
    quantity: o.quantity,
    unit_price: o.unitPrice,
    total_amount: o.totalAmount,
    commission_amount: o.commissionAmount,
    payment_method: o.paymentMethod,
    channel: o.channel,
    status: o.status,
    fulfillment_source: o.fulfillmentSource,
    upstream_source_id: o.upstreamSourceId,
    upstream_order_no: o.upstreamOrderNo,
    upstream_cost_total: o.upstreamCostTotal,
    upstream_status: o.upstreamStatus,
    upstream_error: o.upstreamError,
    created_at: o.createdAt,
    upstream_source_name: upstreamSourceName,
  }));
}

export async function getUpstreamDeliveredProfitAggRepo(db: AppDatabase) {
  const rows = await db
    .select({
      count: sql<number>`count(*)`,
      grossRevenue: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)`,
      totalCommission: sql<number>`COALESCE(SUM(${orders.commissionAmount}), 0)`,
      totalUpstreamCost: sql<number>`COALESCE(SUM(${orders.upstreamCostTotal}), 0)`,
    })
    .from(orders)
    .where(and(eq(orders.fulfillmentSource, 'upstream'), eq(orders.status, 'delivered')));
  return rows[0];
}
