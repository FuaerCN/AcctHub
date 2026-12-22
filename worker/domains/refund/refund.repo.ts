import { and, eq, exists, gt, inArray, isNull, ne, notExists, or, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import {
  affiliateLedgers,
  agents,
  commissionLedger,
  type OrderRefund,
  type OrderRow,
  orderRefunds,
  orders,
  productCards,
  products,
  type RefundMode,
  type RefundRoute,
  type RefundStatus,
  refundCommissionRecoveries,
  supportTickets,
  upstreamOrders,
  users,
  walletEvents,
  walletTransactions,
} from '../../db/schema/index';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import {
  accountCanPost,
  commitWalletEvent,
  promoPosting,
  walletEventKey,
  walletPosting,
} from '../account/wallet-event.repo';
import { RECEIVABLE_OFFSET_MAX_ATTEMPTS } from './recovery-offset.repo';
import { prepareRefundAccountingPlan } from './refund-accounting.repo';
import {
  buildRefundInventoryRollbackSteps,
  prepareRefundInventoryRollbackPlan,
} from './refund-inventory.repo';
import { findRefundTargetOrderRepo, readOrderRefund, refundPollLeaseGuard } from './refund-query.repo';

export {
  buildReceivableOffsetSteps,
  buildReceivableOffsetWhenGuards,
  getAgentTotalReceivableRepo,
  listOpenCommissionReceivablesByAgentIds,
  type OpenCommissionReceivable,
  type PlannedReceivableOffset,
  planReceivableOffsets,
  RECEIVABLE_OFFSET_MAX_ATTEMPTS,
} from './recovery-offset.repo';
export {
  claimRefundPollBatch,
  findRefundPaymentIntentRepo,
  findRefundTargetOrderRepo,
  readOrderRefund,
  readRefundMode,
  releaseRefundPollLease,
  updateProviderRefund,
  upsertRefundPolicyRepo,
} from './refund-query.repo';

type Statement = BatchItem<'sqlite'>;

/** 查询订单是否存在在途未决的上游履约或售后换新采购单（阻断未落定时强行退款关单） */
export async function hasInFlightOrderUpstreamRepo(d1: D1Database, orderNo: string): Promise<boolean> {
  const db = createDb(d1);
  const [row] = await db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        or(eq(upstreamOrders.localOrderNo, orderNo), eq(upstreamOrders.replacementOrderNo, orderNo)),
        inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry', 'after_sale_replace']),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])
      )
    )
    .limit(1);
  return Boolean(row);
}

export async function insertOrderRefund(
  d1: D1Database,
  order: OrderRow,
  input: Omit<typeof orderRefunds.$inferInsert, 'orderNo' | 'mode'>
) {
  const db = createDb(d1);
  const inFlightUpstream = db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        or(
          eq(upstreamOrders.localOrderNo, orders.orderNo),
          eq(upstreamOrders.replacementOrderNo, orders.orderNo)
        ),
        inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry', 'after_sale_replace']),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])
      )
    );
  const activeFailedOrderUpstream = db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.localOrderNo, orders.orderNo),
        inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry']),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown', 'orphan', 'succeeded'])
      )
    );
  const existingWalletRefund = db
    .select({ id: walletTransactions.id })
    .from(walletTransactions)
    .where(
      and(
        eq(walletTransactions.refNo, orders.orderNo),
        eq(walletTransactions.userId, orders.userId),
        inArray(walletTransactions.type, ['refund', 'refund_compensation']),
        gt(walletTransactions.amount, 0)
      )
    );

  return db
    .insert(orderRefunds)
    .select(
      db
        .select({
          orderNo: orders.orderNo,
          operationId: sql<string>`${input.operationId}`.as('operation_id'),
          siteAgentId: sql<number>`${input.siteAgentId}`.as('site_agent_id'),
          mode: sql<RefundMode>`COALESCE((SELECT mode FROM refund_policies WHERE site_agent_id = 0), 'manual')`.as(
            'mode'
          ),
          route: sql<RefundRoute>`${input.route}`.as('route'),
          status: sql<RefundStatus>`${input.status}`.as('status'),
          provider: sql<string>`${input.provider}`.as('provider'),
          paymentIntentNo: sql<string | null>`${input.paymentIntentNo ?? null}`.as('payment_intent_no'),
          originalPayment: sql<string>`${input.originalPayment}`.as('original_payment'),
          currency: sql<string>`${input.currency}`.as('currency'),
          amount: sql<number>`${input.amount}`.as('amount'),
          amountCny: sql<number>`${input.amountCny}`.as('amount_cny'),
          providerRefundId: sql<string | null>`null`.as('provider_refund_id'),
          proofReference: sql<string | null>`null`.as('proof_reference'),
          completionToken: sql<string | null>`null`.as('completion_token'),
          createdAt: sql<string>`datetime('now')`.as('created_at'),
          updatedAt: sql<string>`datetime('now')`.as('updated_at'),
        })
        .from(orders)
        .where(
          and(
            eq(orders.orderNo, order.orderNo),
            eq(orders.status, order.status),
            notExists(inFlightUpstream),
            or(ne(orders.status, 'fulfillment_failed'), notExists(activeFailedOrderUpstream)),
            notExists(existingWalletRefund)
          )
        )
    )
    .onConflictDoNothing({ target: orderRefunds.orderNo });
}

/** 通过 commitWalletEvent 将退款终态与全链路资金、分润追回及状态联动作为单个原子 D1 batch 提交。 */
export async function finishOrderRefund(
  d1: D1Database,
  order: OrderRow,
  event: OrderRefund,
  proof?: { reference: string; providerRefundId?: string },
  pollLease?: string
) {
  const db = createDb(d1);
  const eventKey = walletEventKey('order-refund', order.orderNo);
  const maxAttempts = RECEIVABLE_OFFSET_MAX_ATTEMPTS;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const [plan, invPlan] = await Promise.all([
      prepareRefundAccountingPlan(db, order),
      prepareRefundInventoryRollbackPlan(db, order),
    ]);
    const refundRowMatch = and(
      eq(orderRefunds.orderNo, order.orderNo),
      eq(orderRefunds.status, event.status),
      event.providerRefundId === null
        ? isNull(orderRefunds.providerRefundId)
        : eq(orderRefunds.providerRefundId, event.providerRefundId),
      pollLease ? refundPollLeaseGuard(pollLease) : undefined
    );
    const orderRowMatch = and(eq(orders.orderNo, order.orderNo), eq(orders.status, order.status));

    try {
      const outcome = await commitWalletEvent(
        db,
        {
          eventKey,
          amount: event.amountCny,
          when: and(
            exists(db.select({ orderNo: orderRefunds.orderNo }).from(orderRefunds).where(refundRowMatch)),
            exists(db.select({ id: orders.id }).from(orders).where(orderRowMatch)),
            notExists(
              db
                .select({ id: upstreamOrders.id })
                .from(upstreamOrders)
                .where(
                  and(
                    or(
                      eq(upstreamOrders.localOrderNo, order.orderNo),
                      eq(upstreamOrders.replacementOrderNo, order.orderNo)
                    ),
                    inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry', 'after_sale_replace']),
                    inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])
                  )
                )
            ),
            event.route === 'original_payment'
              ? undefined
              : order.userId
                ? accountCanPost(db, order.userId, event.amountCny)
                : sql`0`,
            plan.promoRefundAmt > 0 && order.userId
              ? accountCanPost(db, order.userId, plan.promoRefundAmt, true)
              : undefined,
            plan.affiliatePlan
              ? exists(
                  db
                    .select({ id: affiliateLedgers.id })
                    .from(affiliateLedgers)
                    .where(
                      and(
                        eq(affiliateLedgers.orderNo, order.orderNo),
                        eq(affiliateLedgers.status, plan.affiliatePlan.ledgerStatus)
                      )
                    )
                )
              : notExists(
                  db
                    .select({ id: affiliateLedgers.id })
                    .from(affiliateLedgers)
                    .where(
                      and(
                        eq(affiliateLedgers.orderNo, order.orderNo),
                        inArray(affiliateLedgers.status, ['pending', 'settled'])
                      )
                    )
                ),
            plan.affiliatePlan && plan.affiliatePlan.clawbackAmt > 0
              ? accountCanPost(db, plan.affiliatePlan.referrerUserId, -plan.affiliatePlan.clawbackAmt, true)
              : undefined,
            plan.affiliatePlan &&
              plan.affiliatePlan.ledgerStatus === 'settled' &&
              plan.affiliatePlan.clawbackAmt < plan.affiliatePlan.rewardAmount
              ? exists(
                  db
                    .select({ id: users.id })
                    .from(users)
                    .where(
                      and(
                        eq(users.id, plan.affiliatePlan.referrerUserId),
                        sql`round(${users.promoBalance}, 2) <= ${plan.affiliatePlan.clawbackAmt} + 0.001`
                      )
                    )
                )
              : undefined,
            ...(plan.recoveries.length === 0
              ? [
                  notExists(
                    db
                      .select({ id: commissionLedger.id })
                      .from(commissionLedger)
                      .where(and(eq(commissionLedger.orderNo, order.orderNo), gt(commissionLedger.amount, 0)))
                  ),
                ]
              : plan.recoveries.flatMap((r) => [
                  ...(r.recovered > 0 ? [accountCanPost(db, r.userId, -r.recovered)] : []),
                  ...(r.receivable > 0
                    ? [
                        exists(
                          db
                            .select({ id: users.id })
                            .from(users)
                            .where(
                              and(
                                eq(users.id, r.userId),
                                sql`round(${users.balance}, 2) <= ${r.recovered} + 0.001`
                              )
                            )
                        ),
                      ]
                    : []),
                ])),
            ...(plan.directCollectFloorPlan
              ? [
                  exists(
                    db
                      .select({ key: walletEvents.eventKey })
                      .from(walletEvents)
                      .where(eq(walletEvents.eventKey, plan.directCollectFloorPlan.debitKey))
                  ),
                  notExists(
                    db
                      .select({ key: walletEvents.eventKey })
                      .from(walletEvents)
                      .where(eq(walletEvents.eventKey, plan.directCollectFloorPlan.refundKey))
                  ),
                  accountCanPost(
                    db,
                    plan.directCollectFloorPlan.sellerUserId,
                    plan.directCollectFloorPlan.floorAmount
                  ),
                ]
              : [])
          ),
        },
        (owned) => {
          const steps: (Statement | { statement: Statement; optional: true })[] = [
            db
              .update(orderRefunds)
              .set({
                status: 'succeeded',
                completionToken: null,
                proofReference: proof?.reference ?? null,
                providerRefundId: proof?.providerRefundId ?? event.providerRefundId,
                updatedAt: sql`datetime('now')`,
              })
              .where(and(refundRowMatch, owned)),
          ];

          if (event.route !== 'original_payment' && event.amountCny > 0 && order.userId) {
            const type = event.route === 'wallet' ? 'refund' : 'refund_compensation';
            steps.push(
              ...walletPosting(db, owned, {
                userId: order.userId,
                type,
                amount: event.amountCny,
                refNo: order.orderNo,
                note: type === 'refund' ? '订单钱包退款' : '在线付款异常钱包补偿',
              })
            );
          }

          if (plan.promoRefundAmt > 0 && order.userId) {
            steps.push(
              ...promoPosting(db, owned, {
                userId: order.userId,
                type: 'refund',
                amount: plan.promoRefundAmt,
                refNo: order.orderNo,
                note: '订单退款退回推广消费金',
              })
            );
          }

          if (plan.affiliatePlan) {
            steps.push(
              db
                .update(affiliateLedgers)
                .set({
                  status: 'clawed_back',
                  clawedBackAmount: plan.affiliatePlan.clawbackAmt,
                })
                .where(
                  and(
                    eq(affiliateLedgers.orderNo, order.orderNo),
                    eq(affiliateLedgers.status, plan.affiliatePlan.ledgerStatus),
                    owned
                  )
                )
            );
            if (plan.affiliatePlan.ledgerStatus === 'settled' && plan.affiliatePlan.clawbackAmt > 0) {
              steps.push(
                ...promoPosting(db, owned, {
                  userId: plan.affiliatePlan.referrerUserId,
                  type: 'clawback',
                  amount: -plan.affiliatePlan.clawbackAmt,
                  refNo: order.orderNo,
                  note: '关联订单退款追缴退佣',
                })
              );
            }
          }

          // 逐个受益代理原子执行：登记追回台账 -> 扣减累计佣金 -> 先扣余额再写钱包流水 -> 写负向佣金冲正
          for (const rec of plan.recoveries) {
            steps.push(
              db.insert(refundCommissionRecoveries).select(sql`
                select ${order.orderNo}, ${rec.beneficiaryAgentId}, ${rec.userId},
                ${rec.assessed}, ${rec.recovered}, ${rec.receivable} where ${owned}
              `),
              db
                .update(agents)
                .set({
                  totalCommission: sql`MAX(0, round(${agents.totalCommission} - ${rec.assessed}, 2))`,
                })
                .where(and(eq(agents.id, rec.beneficiaryAgentId), owned))
            );
            if (rec.recovered > 0) {
              steps.push(
                ...walletPosting(db, owned, {
                  userId: rec.userId,
                  type: 'refund',
                  amount: -rec.recovered,
                  refNo: order.orderNo,
                  note: '订单退款实际追回代理分润',
                }),
                db.insert(commissionLedger).select(sql`
                  select null, ${order.orderNo}, ${rec.beneficiaryAgentId}, ${order.agentId ?? rec.beneficiaryAgentId},
                  0, 'refund_reversal', ${-rec.recovered}, '订单退款实际追回代理分润', datetime('now') where ${owned}
                `)
              );
            }
          }

          if (plan.directCollectFloorPlan) {
            steps.push(
              db.insert(walletEvents).select(sql`
                select ${plan.directCollectFloorPlan.refundKey}, ${crypto.randomUUID()},
                ${plan.directCollectFloorPlan.floorAmount}, datetime('now') where ${owned}
              `),
              ...walletPosting(db, owned, {
                userId: plan.directCollectFloorPlan.sellerUserId,
                type: 'refund',
                amount: plan.directCollectFloorPlan.floorAmount,
                refNo: order.orderNo,
                note: '分站直收代销订单退款，原路退还已扣拿货底价',
              })
            );
          }

          if (order.status === 'delivered' || order.status === 'paid') {
            steps.push({
              statement: db
                .update(products)
                .set({ salesCount: sql`MAX(0, ${products.salesCount} - ${order.quantity})` })
                .where(and(eq(products.id, order.productId), owned)),
              optional: true,
            });
          }

          if (order.agentId && plan.shouldReverseSellerRevenue) {
            steps.push({
              statement: db
                .update(agents)
                .set({ totalRevenue: sql`MAX(0, round(${agents.totalRevenue} - ${event.amountCny}, 2))` })
                .where(and(eq(agents.id, order.agentId), owned)),
              optional: true,
            });
          }

          steps.push(
            {
              statement: db
                .update(productCards)
                .set({ status: 'quarantined' })
                .where(
                  and(eq(productCards.orderNo, order.orderNo), ne(productCards.status, 'quarantined'), owned)
                ),
              optional: true,
            },
            {
              statement: db
                .update(upstreamOrders)
                .set({ status: 'refunded' })
                .where(
                  and(
                    or(
                      eq(upstreamOrders.localOrderNo, order.orderNo),
                      eq(upstreamOrders.replacementOrderNo, order.orderNo)
                    ),
                    inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry', 'after_sale_replace']),
                    eq(upstreamOrders.status, 'succeeded'),
                    owned
                  )
                ),
              optional: true,
            },
            {
              statement: db
                .update(supportTickets)
                .set({ status: 'closed', updatedAt: sql`datetime('now')` })
                .where(
                  and(
                    eq(supportTickets.orderNo, order.orderNo),
                    eq(supportTickets.category, 'after_sale'),
                    ne(supportTickets.status, 'closed'),
                    owned
                  )
                ),
              optional: true,
            },
            db
              .update(orders)
              .set({
                status: 'refunded',
                upstreamStatus: sql`CASE WHEN ${orders.upstreamStatus} = 'none' THEN 'none' ELSE 'refunded' END`,
              })
              .where(and(orderRowMatch, owned)),
            ...buildRefundInventoryRollbackSteps(db, order, invPlan, owned)
          );

          return steps;
        }
      );

      if (outcome.applied) return;
      if (outcome.amount !== null) {
        throw Errors.conflict('退款进度已变化，或账户无法记账，请刷新后核对');
      }

      // 未应用时确认是并发状态/租约已变化，还是因预读到实际执行期间余额变动触发的重算重试
      const [latestRefund, latestOrder] = await Promise.all([
        readOrderRefund(d1, order.orderNo),
        findRefundTargetOrderRepo(d1, order.orderNo),
      ]);
      const stateStillEligible =
        latestRefund?.status === event.status &&
        latestRefund.providerRefundId === event.providerRefundId &&
        latestOrder?.status === order.status &&
        (!pollLease || latestRefund.completionToken === pollLease);

      if (!stateStillEligible || attempt === maxAttempts - 1) {
        throw Errors.conflict('退款进度已变化，或账户无法记账，请刷新后核对');
      }
    } catch (error) {
      if (
        /uq_order_refund_(proof|provider_id)|order_refunds\.provider, order_refunds\.(proof_reference|provider_refund_id)/.test(
          String(error)
        )
      ) {
        throw Errors.conflict('退款证明编号已用于其他订单');
      }
      throw error;
    }
  }
}
