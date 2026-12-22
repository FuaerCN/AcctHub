import { and, desc, eq, inArray, not, sql } from 'drizzle-orm';
import {
  orders,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
} from '../../db/schema/index';
import type { Env } from '../../env';
import { encryptSecret } from '../../infra/crypto';
import { type AppDatabase, createDb } from '../../infra/db';
import { prepareAffiliateRewardAfterOrderFinalization } from '../account/affiliate-posting.repo';
import { clearBalanceOrderStock } from '../orders/orders.balance-recovery.repo';
import { countUpstreamSaleAfterDelivery } from '../orders/orders.repo';
import { orderAbortRequested } from '../orders/orders.wallet.repo';
import { decrementBindingCachedStockRepo } from './upstream.bindings.repo';
import { noOtherActiveOrderPurchase } from './upstream.poll.repo';
import { mapUpstreamSourceRow } from './upstream.repo';

/** 查询商品某规格下所有启用、未熔断且所属上游源活跃的候选路由绑定 */
export async function findCandidateBindingRowsRepo(db: AppDatabase, productId: number, specId: string) {
  const rows = await db
    .select({
      binding: productUpstreamBindings,
      source: upstreamSources,
    })
    .from(productUpstreamBindings)
    .innerJoin(upstreamSources, eq(upstreamSources.id, productUpstreamBindings.sourceId))
    .where(
      and(
        eq(productUpstreamBindings.productId, productId),
        eq(productUpstreamBindings.specId, specId),
        eq(productUpstreamBindings.isEnabled, 1),
        eq(productUpstreamBindings.circuitBrokenReason, ''),
        eq(upstreamSources.status, 'active')
      )
    );

  return rows.map(({ binding, source }) => ({
    binding,
    source: mapUpstreamSourceRow(source),
  }));
}

export async function isUpstreamOnlySpecRepo(db: AppDatabase, productId: number, specId: string) {
  const [policy] = await db
    .select({ id: productUpstreamBindings.id })
    .from(productUpstreamBindings)
    .where(
      and(
        eq(productUpstreamBindings.productId, productId),
        eq(productUpstreamBindings.specId, specId),
        eq(productUpstreamBindings.fulfillmentMode, 'upstream_only')
      )
    )
    .limit(1);
  return Boolean(policy);
}

export async function findBindingWithSourceByIdRepo(db: AppDatabase, bindingId: number) {
  const rows = await db
    .select({
      binding: productUpstreamBindings,
      source: upstreamSources,
    })
    .from(productUpstreamBindings)
    .innerJoin(upstreamSources, eq(upstreamSources.id, productUpstreamBindings.sourceId))
    .where(eq(productUpstreamBindings.id, bindingId))
    .limit(1);
  if (!rows[0]) return null;
  return {
    binding: rows[0].binding,
    source: mapUpstreamSourceRow(rows[0].source),
  };
}

export async function countUpstreamAttemptsForOrderRepo(
  db: AppDatabase,
  localOrderNo: string
): Promise<number> {
  const rows = await db
    .select({ c: sql<number>`count(*)` })
    .from(upstreamOrders)
    .where(eq(upstreamOrders.localOrderNo, localOrderNo));
  return Number(rows[0]?.c || 0);
}

export async function findBlockingUpstreamAttemptRepo(db: AppDatabase, localOrderNo: string) {
  const [attempt] = await db
    .select()
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.localOrderNo, localOrderNo),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown', 'orphan', 'succeeded'])
      )
    )
    .orderBy(desc(upstreamOrders.id))
    .limit(1);
  return attempt ?? null;
}

export async function claimUpstreamOrderRepo(
  db: AppDatabase,
  values: typeof upstreamOrders.$inferInsert,
  guard = sql`1`
) {
  const purpose = values.purpose ?? 'order_fulfill';
  const attempt = await db.get<{ id: number }>(sql`
    INSERT INTO upstream_orders (
      local_order_no, attempt_no, idempotency_out_trade_no, source_id, source_name,
      binding_id, product_id, spec_id, upstream_item_id, upstream_spec_id,
      quantity, upstream_cost, status, purpose
    )
    SELECT ${values.localOrderNo ?? ''}, ${values.attemptNo ?? 1}, ${values.idempotencyOutTradeNo},
      ${values.sourceId}, ${values.sourceName ?? ''}, ${values.bindingId ?? null},
      ${values.productId ?? null}, ${values.specId ?? 'default'}, ${values.upstreamItemId ?? ''},
      ${values.upstreamSpecId ?? ''}, ${values.quantity ?? 1}, ${values.upstreamCost ?? 0},
      ${values.status ?? 'pending'}, ${purpose}
    WHERE (${purpose} NOT IN ('order_fulfill', 'manual_retry') OR (
      EXISTS (
        SELECT 1 FROM orders
        WHERE order_no = ${values.localOrderNo}
          AND status IN ('processing', 'grouping', 'paid', 'upstream_pending', 'fulfillment_failed')
      )
      AND NOT ${orderAbortRequested(db, values.localOrderNo ?? '')}
      AND NOT EXISTS (
        SELECT 1 FROM order_refunds
        WHERE order_no = ${values.localOrderNo} AND status != 'failed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM upstream_orders
        WHERE local_order_no = ${values.localOrderNo}
          AND status IN ('pending', 'timeout_unknown', 'orphan', 'succeeded')
      )
    )) AND ${guard}
    ON CONFLICT(idempotency_out_trade_no) DO NOTHING
    RETURNING id
  `);
  return attempt?.id;
}

export async function insertUpstreamOrderRepo(
  db: AppDatabase,
  values: typeof upstreamOrders.$inferInsert
): Promise<number> {
  const [ins] = await db.insert(upstreamOrders).values(values).returning({ id: upstreamOrders.id });
  return ins.id;
}

export async function updateUpstreamOrderRepo(
  env: Env,
  id: number,
  patch: Partial<typeof upstreamOrders.$inferInsert>
): Promise<boolean> {
  const [cardsJson, rawResponseJson] = await Promise.all([
    patch.cardsJson === undefined ? undefined : encryptSecret(env, patch.cardsJson, `upstream-cards:${id}`),
    patch.rawResponseJson === undefined
      ? undefined
      : encryptSecret(env, patch.rawResponseJson, `upstream-response:${id}`),
  ]);
  const db = createDb(env.DB);
  const [updated] = await db
    .update(upstreamOrders)
    .set({ ...patch, cardsJson, rawResponseJson, updatedAt: sql`datetime('now')` })
    .where(and(eq(upstreamOrders.id, id), inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])))
    .returning({
      id: upstreamOrders.id,
      bindingId: upstreamOrders.bindingId,
      quantity: upstreamOrders.quantity,
    });
  if (updated && patch.status === 'succeeded' && updated.bindingId && Number(updated.quantity || 0) > 0) {
    await decrementBindingCachedStockRepo(db, updated.bindingId, Number(updated.quantity));
  }
  return Boolean(updated);
}

export async function findUpstreamOrderByIdRepo(db: AppDatabase, upOrderId: number) {
  const rows = await db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrderId)).limit(1);
  return rows[0] ?? null;
}

export async function findUpstreamOrderForWebhookRepo(
  db: AppDatabase,
  sourceId: number,
  outTradeNo: string,
  upstreamOrderNo: string
) {
  if (outTradeNo) {
    // 1. 优先按唯一幂等采购号（如 ORD-xxx-A2）精确匹配
    const exactRows = await db
      .select()
      .from(upstreamOrders)
      .where(and(eq(upstreamOrders.sourceId, sourceId), eq(upstreamOrders.idempotencyOutTradeNo, outTradeNo)))
      .limit(1);
    if (exactRows[0]) return exactRows[0];
  }
  if (upstreamOrderNo) {
    // 2. 若回执携带上游单号，优先命中已绑定该上游单号的采购尝试（防止迟到 A1 回执借 localOrderNo 误击在途 A2）
    const boundRows = await db
      .select()
      .from(upstreamOrders)
      .where(and(eq(upstreamOrders.sourceId, sourceId), eq(upstreamOrders.upstreamOrderNo, upstreamOrderNo)))
      .orderBy(desc(upstreamOrders.id))
      .limit(1);
    if (boundRows[0]) return boundRows[0];
  }
  if (outTradeNo) {
    // 3. 回退按 local_order_no 匹配时，优先选取在途且尚未绑定其他上游单号的尝试记录
    const fallbackRows = await db
      .select()
      .from(upstreamOrders)
      .where(and(eq(upstreamOrders.sourceId, sourceId), eq(upstreamOrders.localOrderNo, outTradeNo)))
      .orderBy(
        sql`(CASE WHEN (${upstreamOrders.status} = 'pending' OR ${upstreamOrders.status} = 'timeout_unknown') AND ${upstreamOrders.upstreamOrderNo} = '' THEN 0 WHEN ${upstreamOrders.status} = 'pending' OR ${upstreamOrders.status} = 'timeout_unknown' THEN 1 ELSE 2 END)`,
        desc(upstreamOrders.id)
      )
      .limit(1);
    if (fallbackRows[0]) return fallbackRows[0];
  }
  return null;
}

/** 检测同一上游源下某个上游单号是否已被另一笔不同的采购记录绑定，阻断跨单重放与串单覆写 */
export async function findConflictingUpstreamOrderNoRepo(
  db: AppDatabase,
  sourceId: number,
  upstreamOrderNo: string,
  excludePurchaseId: number
) {
  const clean = upstreamOrderNo.trim();
  if (!clean) return null;
  const rows = await db
    .select({
      id: upstreamOrders.id,
      localOrderNo: upstreamOrders.localOrderNo,
      idempotencyOutTradeNo: upstreamOrders.idempotencyOutTradeNo,
    })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.sourceId, sourceId),
        eq(upstreamOrders.upstreamOrderNo, clean),
        sql`${upstreamOrders.id} != ${excludePurchaseId}`
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/** 已终态判定为 failed 的采购单若迟到收到上游出卡回执，原子转入 orphan 加密封存卡密且严禁篡改在途重试或已退订单 */
export async function quarantineFailedUpstreamOrderCardsRepo(
  env: Env,
  id: number,
  input: {
    upstreamOrderNo: string;
    upstreamCost: number;
    cardsJson: string;
    errorMessage: string;
    rawResponseJson?: string;
  }
): Promise<boolean> {
  const [cardsJson, rawResponseJson] = await Promise.all([
    encryptSecret(env, input.cardsJson, `upstream-cards:${id}`),
    input.rawResponseJson === undefined
      ? undefined
      : encryptSecret(env, input.rawResponseJson, `upstream-response:${id}`),
  ]);
  const db = createDb(env.DB);
  const [updated] = await db
    .update(upstreamOrders)
    .set({
      status: 'orphan',
      ...(input.upstreamOrderNo ? { upstreamOrderNo: input.upstreamOrderNo } : {}),
      ...(input.upstreamCost > 0 ? { upstreamCost: input.upstreamCost } : {}),
      cardsJson,
      errorMessage: input.errorMessage,
      ...(rawResponseJson !== undefined ? { rawResponseJson } : {}),
      updatedAt: sql`datetime('now')`,
    })
    .where(and(eq(upstreamOrders.id, id), eq(upstreamOrders.status, 'failed')))
    .returning({ id: upstreamOrders.id });
  return Boolean(updated);
}

/** 轮询仍未终结时递增值重试计数并刷入当前时间戳放到队尾；超过 30 次自动标为 orphan 等待人工排查 */
export async function bumpUpstreamOrderRetryRepo(
  db: AppDatabase,
  id: number,
  errorMsg: string,
  discoveredUpstreamOrderNo?: string
): Promise<{ retryCount: number; markedOrphan: boolean }> {
  const cleanUpNo = (discoveredUpstreamOrderNo || '').trim();
  const [updated] = await db
    .update(upstreamOrders)
    .set({
      retryCount: sql`COALESCE(${upstreamOrders.retryCount}, 0) + 1`,
      errorMessage: errorMsg.slice(0, 300),
      ...(cleanUpNo
        ? {
            upstreamOrderNo: sql`CASE WHEN COALESCE(${upstreamOrders.upstreamOrderNo}, '') = '' THEN ${cleanUpNo} ELSE ${upstreamOrders.upstreamOrderNo} END`,
          }
        : {}),
      updatedAt: sql`datetime('now')`,
    })
    .where(and(eq(upstreamOrders.id, id), inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])))
    .returning({ retryCount: upstreamOrders.retryCount });

  const retryCount = Number(updated?.retryCount ?? 0);
  if (retryCount >= 30) {
    const [orphan] = await db
      .update(upstreamOrders)
      .set({
        status: 'orphan',
        errorMessage: `轮询超过 30 次仍未出卡，已自动转为 orphan 待人工核查（${errorMsg.slice(0, 180)}）`,
        updatedAt: sql`datetime('now')`,
      })
      .where(and(eq(upstreamOrders.id, id), inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])))
      .returning({ id: upstreamOrders.id });
    return { retryCount, markedOrphan: Boolean(orphan) };
  }

  return { retryCount, markedOrphan: false };
}

export async function findOrderWithProductWarrantyRepo(db: AppDatabase, orderNo: string) {
  const rows = await db
    .select({
      order: orders,
      prodWarrantyType: products.warrantyType,
      prodWarrantyDays: products.warrantyDays,
      prodWarrantySummary: products.warrantySummary,
      prodBasePrice: products.basePrice,
      prodSpecsJson: products.specsJson,
      prodStockMode: products.stockMode,
      prodDeliveryType: products.deliveryType,
      prodBundleItemsJson: products.bundleItemsJson,
    })
    .from(orders)
    .leftJoin(products, eq(products.id, orders.productId))
    .where(eq(orders.orderNo, orderNo))
    .limit(1);
  return rows[0] ?? null;
}

/** 回写上游延迟交付订单在补结算分润后的 commission_amount */
export async function updateOrderCommissionAmountRepo(
  db: AppDatabase,
  orderNo: string,
  commissionAmount: number
): Promise<void> {
  await db
    .update(orders)
    .set({ commissionAmount: Number(commissionAmount.toFixed(2)) })
    .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'delivered')));
}

/** CAS 将非退款、非已交付订单原子推进为已交付，同批原子推进关联上游单至 succeeded 防并发误标 orphan */
export async function finalizeOrderDeliveredCasRepo(
  db: AppDatabase,
  input: {
    localOrderNo: string;
    payload: string;
    upstreamSourceId?: number | null;
    upstreamOrderNo?: string;
    upstreamCostTotal?: number;
    expectedActiveUpstreamOrderId?: number | null;
    resetUpstreamAttribution?: boolean;
    completeUpstreamOrder?: {
      id: number;
      upstreamOrderNo?: string;
      upstreamCost?: number;
      cardsJsonEncrypted: string;
      rawResponseJsonEncrypted?: string;
    };
  }
): Promise<{ delivered: boolean; settledBinding?: { bindingId: number; quantity: number } }> {
  const deliveredAtIso = new Date().toISOString();
  const finalize = db
    .update(orders)
    .set({
      status: 'delivered',
      deliveredPayload: input.payload,
      deliveredAt: sql`COALESCE(${orders.deliveredAt}, ${deliveredAtIso})`,
      fulfillmentSource: 'upstream',
      ...(input.resetUpstreamAttribution
        ? { upstreamSourceId: input.upstreamSourceId ?? null }
        : input.upstreamSourceId
          ? { upstreamSourceId: input.upstreamSourceId }
          : {}),
      ...(input.resetUpstreamAttribution
        ? { upstreamOrderNo: input.upstreamOrderNo ?? '' }
        : input.upstreamOrderNo
          ? { upstreamOrderNo: input.upstreamOrderNo }
          : {}),
      ...(input.resetUpstreamAttribution
        ? { upstreamCostTotal: Number(input.upstreamCostTotal ?? 0) }
        : input.upstreamCostTotal && input.upstreamCostTotal > 0
          ? { upstreamCostTotal: input.upstreamCostTotal }
          : {}),
      upstreamStatus: 'delivered',
      upstreamError: '',
    })
    .where(
      and(
        eq(orders.orderNo, input.localOrderNo),
        not(orderAbortRequested(db, input.localOrderNo)),
        sql`NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_no = ${input.localOrderNo} AND status != 'failed')`,
        ...(input.expectedActiveUpstreamOrderId
          ? [
              sql`EXISTS (SELECT 1 FROM upstream_orders WHERE id = ${input.expectedActiveUpstreamOrderId} AND status IN ('pending', 'timeout_unknown'))`,
            ]
          : []),
        inArray(orders.status, ['paid', 'processing', 'upstream_pending', 'fulfillment_failed'])
      )
    )
    .returning({ id: orders.id });
  const rewards = await prepareAffiliateRewardAfterOrderFinalization(db, input.localOrderNo, 'delivered');
  const upSettle = input.completeUpstreamOrder
    ? [
        db
          .update(upstreamOrders)
          .set({
            status: 'succeeded',
            ...(input.completeUpstreamOrder.upstreamOrderNo
              ? { upstreamOrderNo: input.completeUpstreamOrder.upstreamOrderNo }
              : {}),
            ...(input.completeUpstreamOrder.upstreamCost && input.completeUpstreamOrder.upstreamCost > 0
              ? { upstreamCost: input.completeUpstreamOrder.upstreamCost }
              : {}),
            cardsJson: input.completeUpstreamOrder.cardsJsonEncrypted,
            ...(input.completeUpstreamOrder.rawResponseJsonEncrypted !== undefined
              ? { rawResponseJson: input.completeUpstreamOrder.rawResponseJsonEncrypted }
              : {}),
            errorMessage: '',
            updatedAt: sql`datetime('now')`,
          })
          .where(
            and(
              eq(upstreamOrders.id, input.completeUpstreamOrder.id),
              inArray(upstreamOrders.status, ['pending', 'timeout_unknown']),
              sql`EXISTS (SELECT 1 FROM orders WHERE order_no = ${input.localOrderNo} AND status = 'delivered' AND delivered_payload = ${input.payload})`
            )
          )
          .returning({ bindingId: upstreamOrders.bindingId, quantity: upstreamOrders.quantity }),
      ]
    : [];
  const results = await db.batch([
    finalize,
    ...upSettle,
    countUpstreamSaleAfterDelivery(db, input.localOrderNo),
    ...rewards,
    clearBalanceOrderStock(db, input.localOrderNo),
  ]);
  const updated = results[0] as Array<{ id: number }>;
  const settledRow =
    upSettle.length > 0
      ? (results[1] as Array<{ bindingId: number | null; quantity: number }>)[0]
      : undefined;
  return {
    delivered: updated.length === 1,
    ...(settledRow?.bindingId && Number(settledRow.quantity || 0) > 0
      ? { settledBinding: { bindingId: settledRow.bindingId, quantity: Number(settledRow.quantity) } }
      : {}),
  };
}

export async function markPendingOrderFailedRepo(
  db: AppDatabase,
  localOrderNo: string,
  errorMessage: string,
  recoveredPurchaseId?: number
): Promise<void> {
  await db
    .update(orders)
    .set({
      status: 'fulfillment_failed',
      upstreamStatus: 'failed',
      upstreamError: errorMessage,
    })
    .where(
      and(
        eq(orders.orderNo, localOrderNo),
        recoveredPurchaseId === undefined
          ? inArray(orders.status, ['processing', 'upstream_pending'])
          : and(
              eq(orders.status, 'upstream_pending'),
              noOtherActiveOrderPurchase(localOrderNo, recoveredPurchaseId)
            )
      )
    );
}

export async function updateOrderUpstreamStateRepo(
  db: AppDatabase,
  orderNo: string,
  patch: Partial<typeof orders.$inferInsert>
): Promise<boolean> {
  const [updated] = await db
    .update(orders)
    .set(patch)
    .where(
      and(
        eq(orders.orderNo, orderNo),
        eq(orders.status, 'fulfillment_failed'),
        sql`NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_no = ${orderNo} AND status != 'failed')`
      )
    )
    .returning({ id: orders.id });
  return Boolean(updated);
}

/** 当上游已同步出卡(succeeded)但本地订单终态 CAS 交付失败(并发退款/已交付)时，将采购单转存 orphan 防台账静默失真 */
export async function markSucceededUpstreamOrderOrphanRepo(
  db: AppDatabase,
  id: number,
  errorMessage: string
): Promise<boolean> {
  const [updated] = await db
    .update(upstreamOrders)
    .set({ status: 'orphan', errorMessage, updatedAt: sql`datetime('now')` })
    .where(and(eq(upstreamOrders.id, id), eq(upstreamOrders.status, 'succeeded')))
    .returning({ id: upstreamOrders.id });
  return Boolean(updated);
}
