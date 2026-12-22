import { and, desc, eq, inArray, lte, ne, or, sql } from 'drizzle-orm';
import {
  adminAuditLogs,
  mailOutbox,
  orderRefunds,
  orders,
  paymentIntents,
  productUpstreamBindings,
  supportTickets,
  ticketMessages,
  upstreamOrders,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export {
  abortLocalReplacementAndReleaseCardsRepo,
  claimLocalReplacementCardAtomicRepo,
  failStaleLocalReplacementOrderRepo,
  listCandidateLocalReplacementCardsRepo,
  parseRecordedLocalReplacementCardIds,
  recordClaimedLocalReplacementCardsRepo,
  releaseLocalReplacementCardsRepo,
} from './upstream.replacement-local.repo';

const pending = inArray(upstreamOrders.status, ['pending', 'timeout_unknown']);

/** 校验关联订单是否存在进行中或已成功的退款记录（防退款在途并发触发售后换新） */
export async function hasActiveOrderRefundRepo(db: AppDatabase, orderNo: string): Promise<boolean> {
  const [row] = await db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orderNo), ne(orderRefunds.status, 'failed')))
    .limit(1);
  return Boolean(row);
}

/** 校验在线订单关联的支付单是否已真实确认付款（兼容曾过期重开新支付单及总控掉单人工核账放行订单） */
export async function hasPaidOrderPaymentIntentRepo(
  db: AppDatabase,
  orderNo: string,
  orderId?: number
): Promise<boolean> {
  const [payment] = await db
    .select({ id: paymentIntents.id })
    .from(paymentIntents)
    .where(
      and(
        eq(paymentIntents.bizType, 'order'),
        eq(paymentIntents.bizRef, orderNo),
        eq(paymentIntents.status, 'paid')
      )
    )
    .limit(1);
  if (payment) return true;

  const targetCond =
    orderId && orderId > 0
      ? or(eq(adminAuditLogs.targetId, String(orderId)), eq(adminAuditLogs.targetId, orderNo))
      : eq(adminAuditLogs.targetId, orderNo);
  const [manualAudit] = await db
    .select({ id: adminAuditLogs.id })
    .from(adminAuditLogs)
    .where(
      and(
        eq(adminAuditLogs.targetType, 'order'),
        inArray(adminAuditLogs.action, ['order.manual_confirm', 'order.upstream_manual_fulfill']),
        targetCond
      )
    )
    .limit(1);
  return Boolean(manualAudit);
}

/** 按工单 ID 查询当前处理周期绑定的售后换新采购单 */
export async function findReplacementByTicketIdRepo(db: AppDatabase, ticketId: number) {
  const [row] = await db
    .select()
    .from(upstreamOrders)
    .where(eq(upstreamOrders.replacementTicketId, ticketId))
    .limit(1);
  return row ?? null;
}

/** 查询某张工单最近一次已成功交付的售后换新记录（兼容多轮工单重开归档唯一槽位后的邮件状态查询与重发） */
export async function findLatestSucceededReplacementByTicketRepo(
  db: AppDatabase,
  ticketId: number,
  orderNo: string
) {
  const direct = await findReplacementByTicketIdRepo(db, ticketId);
  if (direct?.status === 'succeeded') return direct;
  if (!orderNo) return null;
  const opNo = `${orderNo}-RP-${ticketId}`;
  const [archived] = await db
    .select()
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        eq(upstreamOrders.localOrderNo, opNo),
        eq(upstreamOrders.status, 'succeeded')
      )
    )
    .orderBy(desc(upstreamOrders.id))
    .limit(1);
  return archived ?? null;
}

/** 统计某张工单已发起过的售后换新最大尝试序号（精确命中唯一槽位与 local_order_no 索引，免疫通配符干扰） */
export async function countReplacementAttemptsByTicketRepo(
  db: AppDatabase,
  orderNo: string,
  ticketId: number
): Promise<number> {
  const opNo = `${orderNo}-RP-${ticketId}`;
  const [row] = await db
    .select({
      c: sql<number>`count(*)`,
      maxAttempt: sql<number>`COALESCE(MAX(${upstreamOrders.attemptNo}), 0)`,
    })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        or(eq(upstreamOrders.replacementTicketId, ticketId), eq(upstreamOrders.localOrderNo, opNo))
      )
    );
  return Math.max(Number(row?.c ?? 0), Number(row?.maxAttempt ?? 0));
}

/** 将明确失败（status = 'failed'）的售后换新尝试解除工单唯一槽位绑定，保留失败台账并允许切源或补货后重试 */
export async function detachFailedReplacementTicketLockRepo(
  db: AppDatabase,
  ticketId: number,
  exactPurchaseId?: number
): Promise<boolean> {
  const updated = await db
    .update(upstreamOrders)
    .set({ replacementTicketId: null, updatedAt: sql`datetime('now')` })
    .where(
      and(
        exactPurchaseId !== undefined ? eq(upstreamOrders.id, exactPurchaseId) : undefined,
        eq(upstreamOrders.replacementTicketId, ticketId),
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        eq(upstreamOrders.status, 'failed')
      )
    )
    .returning({ id: upstreamOrders.id });
  return updated.length > 0;
}

/** 汇总同一原订单已占用额度的售后换新累计件数（含在途、已成功与待核销 orphan，阻断异常或并发超额换卡） */
export async function sumActiveReplacementQuantityByOrderRepo(
  db: AppDatabase,
  orderNo: string
): Promise<number> {
  const [row] = await db
    .select({ total: sql<number>`COALESCE(SUM(${upstreamOrders.quantity}), 0)` })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.replacementOrderNo, orderNo),
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown', 'succeeded', 'orphan'])
      )
    );
  return Number(row?.total ?? 0);
}

/** 单条 SQL 原子抢占售后换新采购单槽位，在写锁内核验工单唯一性、原订单累计换新额度与退款互斥状态。 */
export async function claimReplacementOrderRepo(
  db: AppDatabase,
  values: typeof upstreamOrders.$inferInsert,
  maxOrderQuantity: number
) {
  const reqQty = Math.max(1, Number(values.quantity ?? 1));
  const row = await db.get<typeof upstreamOrders.$inferSelect>(sql`
    INSERT INTO upstream_orders (
      local_order_no, attempt_no, idempotency_out_trade_no, source_id, source_name,
      binding_id, product_id, spec_id, upstream_item_id, upstream_spec_id,
      quantity, upstream_cost, status, purpose,
      replacement_ticket_id, replacement_order_no, replacement_note
    )
    SELECT
      ${values.localOrderNo ?? ''}, ${values.attemptNo ?? 1}, ${values.idempotencyOutTradeNo},
      ${values.sourceId}, ${values.sourceName ?? ''}, ${values.bindingId ?? null},
      ${values.productId ?? null}, ${values.specId ?? 'default'}, ${values.upstreamItemId ?? ''},
      ${values.upstreamSpecId ?? ''}, ${reqQty}, ${values.upstreamCost ?? 0},
      ${values.status ?? 'pending'}, 'after_sale_replace',
      ${values.replacementTicketId ?? null}, ${values.replacementOrderNo ?? null}, ${values.replacementNote ?? null}
    WHERE (
      SELECT COALESCE(SUM(u.quantity), 0)
      FROM upstream_orders u
      WHERE u.replacement_order_no = ${values.replacementOrderNo ?? ''}
        AND u.purpose = 'after_sale_replace'
        AND u.status IN ('pending', 'timeout_unknown', 'succeeded', 'orphan')
    ) + ${reqQty} <= ${maxOrderQuantity}
    AND EXISTS (
      SELECT 1 FROM orders o
      WHERE o.order_no = ${values.replacementOrderNo ?? ''}
        AND o.status = 'delivered'
        AND o.product_owner_agent_id = 0
    )
    AND EXISTS (
      SELECT 1 FROM support_tickets t
      WHERE t.id = ${values.replacementTicketId ?? 0}
        AND t.order_no = ${values.replacementOrderNo ?? ''}
        AND t.category = 'after_sale'
        AND t.status IN ('open', 'agent_replied', 'escalated', 'admin_replied')
    )
    AND NOT EXISTS (
      SELECT 1 FROM order_refunds r
      WHERE r.order_no = ${values.replacementOrderNo ?? ''} AND r.status <> 'failed'
    )
    ON CONFLICT DO NOTHING
    RETURNING
      id,
      local_order_no AS localOrderNo,
      attempt_no AS attemptNo,
      idempotency_out_trade_no AS idempotencyOutTradeNo,
      source_id AS sourceId,
      source_name AS sourceName,
      binding_id AS bindingId,
      product_id AS productId,
      spec_id AS specId,
      upstream_item_id AS upstreamItemId,
      upstream_spec_id AS upstreamSpecId,
      quantity,
      upstream_order_no AS upstreamOrderNo,
      upstream_cost AS upstreamCost,
      status,
      purpose,
      replacement_ticket_id AS replacementTicketId,
      replacement_order_no AS replacementOrderNo,
      replacement_note AS replacementNote,
      replacement_mail_status AS replacementMailStatus,
      replacement_settlement_token AS replacementSettlementToken,
      cards_json AS cardsJson,
      error_message AS errorMessage,
      raw_response_json AS rawResponseJson,
      retry_count AS retryCount,
      created_at AS createdAt,
      updated_at AS updatedAt
  `);
  return row ?? null;
}

/** 当并发 CAS 竞争暂未收敛时先将已出卡密密封落盘至 pending 记录，防止同步响应卡密丢失并供后续查单自愈 */
export async function savePendingReplacementCardsRepo(
  db: AppDatabase,
  purchaseId: number,
  data: {
    upstreamOrderNo: string;
    upstreamCost: number;
    cardsJson: string;
  }
) {
  await db
    .update(upstreamOrders)
    .set({
      upstreamOrderNo: data.upstreamOrderNo,
      upstreamCost: data.upstreamCost,
      cardsJson: data.cardsJson,
      updatedAt: sql`datetime('now')`,
    })
    .where(and(eq(upstreamOrders.id, purchaseId), pending));
}

export async function orphanReplacementRepo(
  db: AppDatabase,
  purchaseId: number,
  data: {
    upstreamOrderNo: string;
    upstreamCost: number;
    cardsJson: string;
    errorMessage?: string;
  }
) {
  await db
    .update(upstreamOrders)
    .set({
      upstreamOrderNo: data.upstreamOrderNo,
      upstreamCost: data.upstreamCost,
      cardsJson: data.cardsJson,
      status: 'orphan',
      errorMessage: data.errorMessage || '原交付或发起工单需人工核对',
      updatedAt: sql`datetime('now')`,
    })
    .where(and(eq(upstreamOrders.id, purchaseId), pending));
}

export async function completeReplacementRepo(
  db: AppDatabase,
  input: {
    purchaseId: number;
    orderNo: string;
    ticketId: number;
    previousDelivery: string;
    newDelivery: string;
    cardsJson: string;
    upstreamOrderNo: string;
    actualCost: number;
    reply: string;
  }
) {
  const token = crypto.randomUUID();
  const ownsWrite = sql`EXISTS (SELECT 1 FROM upstream_orders WHERE id = ${input.purchaseId}
    AND replacement_settlement_token = ${token})`;
  const verifiesOrder = sql`EXISTS (SELECT 1 FROM orders WHERE order_no = ${input.orderNo}
    AND status = 'delivered' AND product_owner_agent_id = 0 AND delivered_payload = ${input.previousDelivery})
    AND NOT EXISTS (SELECT 1 FROM order_refunds WHERE order_no = ${input.orderNo} AND status != 'failed')`;
  const verifiesTicket = sql`EXISTS (SELECT 1 FROM support_tickets WHERE id = ${input.ticketId}
    AND order_no = ${input.orderNo} AND category = 'after_sale' AND status <> 'closed')`;
  const result = await db.batch([
    db
      .update(upstreamOrders)
      .set({
        status: 'succeeded',
        upstreamOrderNo: input.upstreamOrderNo,
        upstreamCost: input.actualCost,
        cardsJson: input.cardsJson,
        replacementSettlementToken: token,
        replacementMailStatus: 'pending',
        errorMessage: '',
        updatedAt: sql`datetime('now')`,
      })
      .where(and(eq(upstreamOrders.id, input.purchaseId), pending, verifiesOrder, verifiesTicket)),
    db
      .update(orders)
      .set({
        deliveredPayload: input.newDelivery,
        upstreamCostTotal: sql`round(${orders.upstreamCostTotal} + ${input.actualCost}, 2)`,
      })
      .where(and(eq(orders.orderNo, input.orderNo), ownsWrite)),
    db.insert(ticketMessages).select(
      db
        .select({
          id: sql<number>`NULL`.as('id'),
          ticketId: sql<number>`${input.ticketId}`.as('ticket_id'),
          senderRole: sql<string>`'admin'`.as('sender_role'),
          senderName: sql<string>`'平台总控客服'`.as('sender_name'),
          content: sql<string>`${input.reply}`.as('content'),
          createdAt: sql<string>`datetime('now')`.as('created_at'),
        })
        .from(upstreamOrders)
        .where(
          and(eq(upstreamOrders.id, input.purchaseId), eq(upstreamOrders.replacementSettlementToken, token))
        )
    ),
    db
      .update(supportTickets)
      .set({ status: 'resolved', updatedAt: sql`datetime('now')` })
      .where(and(eq(supportTickets.id, input.ticketId), ownsWrite)),
    db
      .update(productUpstreamBindings)
      .set({
        cachedStock: sql`MAX(0, ${productUpstreamBindings.cachedStock} - COALESCE((SELECT quantity FROM upstream_orders WHERE id = ${input.purchaseId}), 1))`,
        updatedAt: sql`datetime('now')`,
      })
      .where(
        and(
          sql`${productUpstreamBindings.id} = (SELECT binding_id FROM upstream_orders WHERE id = ${input.purchaseId})`,
          ownsWrite
        )
      ),
  ]);
  return (result[0].meta.changes ?? 0) > 0;
}

/**
 * 手动重发售后换新邮件前清理未处于活跃租约且未发送成功的历史发信箱记录：
 * - 解决首次发信因未配置邮箱（disabled）或超限（failed）被清空 payload 后，onConflictDoNothing 无法重填密文载荷导致的重发哑火；
 * - 同时解除处于退避等待期（status = 'pending' 且 lease_until <= now）的延迟窗口，并以最新分站有效主域名重新渲染邮件入队。
 */
export async function retryReplacementMailRepo(
  db: AppDatabase,
  ownerAgentId: number,
  eventKey: string,
  nowMs = Date.now()
) {
  await db
    .delete(mailOutbox)
    .where(
      and(
        eq(mailOutbox.ownerAgentId, ownerAgentId),
        eq(mailOutbox.eventKey, eventKey),
        inArray(mailOutbox.status, ['failed', 'disabled', 'pending']),
        lte(mailOutbox.leaseUntil, nowMs)
      )
    );
}

export async function rememberReplacementMailStatusRepo(db: AppDatabase, purchaseId: number, status: string) {
  await db
    .update(upstreamOrders)
    .set({ replacementMailStatus: status })
    .where(and(eq(upstreamOrders.id, purchaseId), ne(upstreamOrders.replacementMailStatus, 'sent')));
}
