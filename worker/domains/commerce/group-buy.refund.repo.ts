import { roundCurrency } from '@shared/domain/money';
import { and, asc, eq, exists, inArray, ne, notExists, or, type SQL, sql } from 'drizzle-orm';
import {
  coupons,
  groupBuyMembers,
  orderRefunds,
  orders,
  paymentIntents,
  promoTransactions,
  users,
  walletEvents,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import {
  accountCanPost,
  commitWalletEvent,
  promoPosting,
  readWalletEvent,
  walletEventKey,
  walletPosting,
} from '../account/wallet-event.repo';
import { clearBalanceOrderStock, directOrderCouponKey } from '../orders/orders.balance-recovery.repo';
import { balanceOrderCouponKey } from '../orders/orders.wallet.repo';
import { type PaymentFulfillLease, paymentFulfillLeaseGuard } from '../payment/payment.repo';

export type GroupBuyCouponRollback =
  | { kind: 'direct'; couponId: number }
  | { kind: 'balance_order' }
  | { kind: 'payment_intent'; lease: PaymentFulfillLease }
  | { kind: 'auto' };

/** 拼团参团失败/超时未成团原子退款（单批提交钱包余额、推广消费金、优惠券回滚与订单/团员状态） */
export async function refundGroupBuyMemberAtomicallyRepo(
  db: AppDatabase,
  input: {
    orderNo: string;
    userId: number;
    cashAmount: number;
    promoAmount: number;
    memberId?: number;
    couponRollback?: GroupBuyCouponRollback;
    guard?: SQL;
    note: string;
  }
): Promise<{ applied: boolean }> {
  const cashAmount = Math.max(0, roundCurrency(input.cashAmount));
  const promoRequested = Math.max(0, roundCurrency(input.promoAmount));

  let promoToRefund = 0;
  if (promoRequested >= 0.01) {
    const promoRow = await db
      .select({
        outstanding: sql<number>`max(0, round(-coalesce(sum(${promoTransactions.amount}), 0), 2))`,
      })
      .from(promoTransactions)
      .where(
        and(
          eq(promoTransactions.refNo, input.orderNo),
          eq(promoTransactions.userId, input.userId),
          inArray(promoTransactions.type, ['spend', 'refund'])
        )
      )
      .get();
    promoToRefund = Math.min(promoRequested, roundCurrency(Number(promoRow?.outstanding ?? 0)));
  }

  const isAutoRollback = input.couponRollback?.kind === 'auto';
  const [autoOrderRow, autoBalCoupon, autoDirCoupon] = isAutoRollback
    ? await Promise.all([
        db
          .select({
            paymentIntentNo: orders.paymentIntentNo,
            paymentMethod: orders.paymentMethod,
            couponCode: orders.couponCode,
            agentId: orders.agentId,
          })
          .from(orders)
          .where(eq(orders.orderNo, input.orderNo))
          .get(),
        readWalletEvent(db, balanceOrderCouponKey(input.orderNo)),
        readWalletEvent(db, directOrderCouponKey(input.orderNo)),
      ])
    : [undefined, undefined, undefined];

  const leaseGuard =
    input.couponRollback?.kind === 'payment_intent'
      ? paymentFulfillLeaseGuard(input.couponRollback.lease)
      : undefined;

  const event = await commitWalletEvent(
    db,
    {
      eventKey: walletEventKey('group-buy-refund', input.orderNo),
      amount: cashAmount,
      when: and(
        input.guard,
        leaseGuard,
        exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, input.orderNo), inArray(orders.status, ['processing', 'grouping'])))
        ),
        notExists(
          db
            .select({ orderNo: orderRefunds.orderNo })
            .from(orderRefunds)
            .where(and(eq(orderRefunds.orderNo, input.orderNo), ne(orderRefunds.status, 'failed')))
        ),
        accountCanPost(db, input.userId, cashAmount)
      ),
    },
    (owned) => {
      const steps: Parameters<Parameters<typeof commitWalletEvent>[2]>[0] extends never
        ? never
        : ReturnType<Parameters<typeof commitWalletEvent>[2]> = [];

      if (cashAmount > 0) {
        steps.push(
          ...walletPosting(db, owned, {
            userId: input.userId,
            type: 'refund',
            amount: cashAmount,
            refNo: input.orderNo,
            note: input.note,
          })
        );
      }

      if (promoToRefund >= 0.01) {
        steps.push(
          ...promoPosting(db, owned, {
            userId: input.userId,
            type: 'refund',
            amount: promoToRefund,
            refNo: input.orderNo,
            note: `${input.note}（退还推广消费金）`,
          })
        );
      }

      if (input.couponRollback?.kind === 'direct') {
        const couponId = input.couponRollback.couponId;
        steps.push({
          statement: db
            .update(coupons)
            .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
            .where(and(eq(coupons.id, couponId), owned)),
          optional: true,
        });
        steps.push({
          statement: db
            .delete(walletEvents)
            .where(and(eq(walletEvents.eventKey, directOrderCouponKey(input.orderNo)), owned)),
          optional: true,
        });
      } else if (input.couponRollback?.kind === 'balance_order') {
        const claimedCoupon = db
          .select({ id: walletEvents.amount })
          .from(walletEvents)
          .where(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)));
        steps.push({
          statement: db
            .update(coupons)
            .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
            .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
          optional: true,
        });
        steps.push({
          statement: db
            .delete(walletEvents)
            .where(and(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)), owned)),
          optional: true,
        });
      } else if (input.couponRollback?.kind === 'payment_intent') {
        const intentCond = eq(paymentIntents.intentNo, input.couponRollback.lease.intentNo);
        const claimedCoupon = db
          .select({
            id: sql<number>`json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')`,
          })
          .from(paymentIntents)
          .where(intentCond);
        steps.push({
          statement: db
            .update(coupons)
            .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
            .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
          optional: true,
        });
        steps.push({
          statement: db
            .update(paymentIntents)
            .set({ payloadJson: sql`json_remove(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')` })
            .where(and(intentCond, owned)),
          optional: true,
        });
      } else if (input.couponRollback?.kind === 'auto') {
        if (autoBalCoupon) {
          const claimedCoupon = db
            .select({ id: walletEvents.amount })
            .from(walletEvents)
            .where(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)));
          steps.push(
            {
              statement: db
                .update(coupons)
                .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
                .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
              optional: true,
            },
            {
              statement: db
                .delete(walletEvents)
                .where(and(eq(walletEvents.eventKey, balanceOrderCouponKey(input.orderNo)), owned)),
              optional: true,
            }
          );
        } else if (autoDirCoupon) {
          const claimedCoupon = db
            .select({ id: walletEvents.amount })
            .from(walletEvents)
            .where(eq(walletEvents.eventKey, directOrderCouponKey(input.orderNo)));
          steps.push(
            {
              statement: db
                .update(coupons)
                .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
                .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
              optional: true,
            },
            {
              statement: db
                .delete(walletEvents)
                .where(and(eq(walletEvents.eventKey, directOrderCouponKey(input.orderNo)), owned)),
              optional: true,
            }
          );
        } else if (autoOrderRow?.paymentIntentNo) {
          // 异步支付单仅按 $.fulfill_coupon_id 精准回滚；若此前已被移除，不会按 couponCode 二次兜底减扣
          const intentCond = eq(paymentIntents.intentNo, autoOrderRow.paymentIntentNo);
          const claimedCoupon = db
            .select({
              id: sql<number>`json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')`,
            })
            .from(paymentIntents)
            .where(intentCond);
          steps.push(
            {
              statement: db
                .update(coupons)
                .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
                .where(and(eq(coupons.id, sql`(${claimedCoupon})`), owned)),
              optional: true,
            },
            {
              statement: db
                .update(paymentIntents)
                .set({ payloadJson: sql`json_remove(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')` })
                .where(
                  and(
                    intentCond,
                    sql`json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id') IS NOT NULL`,
                    owned
                  )
                ),
              optional: true,
            }
          );
        } else if (
          autoOrderRow &&
          !autoOrderRow.paymentIntentNo &&
          autoOrderRow.paymentMethod !== 'balance' &&
          autoOrderRow.couponCode?.trim()
        ) {
          // 无事件凭证的非余额即时单：按下单站点 (coalesce(agentId, 0), upper(code)) 隔离回滚
          const upperCode = autoOrderRow.couponCode.trim().toUpperCase();
          const fallbackCoupon = db
            .select({ id: coupons.id })
            .from(coupons)
            .where(
              and(
                eq(coupons.ownerAgentId, autoOrderRow.agentId ?? 0),
                sql`upper(${coupons.code}) = ${upperCode}`
              )
            )
            .orderBy(asc(coupons.id))
            .limit(1);
          steps.push({
            statement: db
              .update(coupons)
              .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
              .where(and(eq(coupons.id, sql`(${fallbackCoupon})`), owned)),
            optional: true,
          });
        }
      }

      steps.push(
        db
          .update(orders)
          .set({ status: 'refunded' })
          .where(
            and(eq(orders.orderNo, input.orderNo), inArray(orders.status, ['processing', 'grouping']), owned)
          )
      );

      if (input.memberId) {
        steps.push(
          db
            .update(groupBuyMembers)
            .set({ status: 'refunded' })
            .where(and(eq(groupBuyMembers.id, input.memberId), eq(groupBuyMembers.status, 'paid'), owned))
        );
      }

      if (input.couponRollback?.kind === 'balance_order' || input.couponRollback?.kind === 'auto') {
        steps.push({
          statement: clearBalanceOrderStock(db, input.orderNo, { allowRefunded: true }),
          optional: true,
        });
      }

      return steps;
    }
  );

  return { applied: event.applied };
}

/**
 * 超时拼团成员无法执行常规钱包入账时的防死锁收敛：
 * 1) 若订单此前已处于 refunded/delivered 或已有拼团退款事件，直接对齐成员状态；
 * 2) 若关联用户账号已被物理删除导致钱包入账前置不成立，在订单仍处于 processing/grouping 的原子守卫下回滚其已占优惠券并将订单置为 fulfillment_failed 供人工兜底，防止并发重复回扣或阻塞定时队列。
 */
export async function reconcileUnrefundableExpiredMemberRepo(
  db: AppDatabase,
  input: { memberId: number; orderNo: string; userId: number; reason: string }
): Promise<boolean> {
  const [orderRow, userRow, gbRefundEvt] = await Promise.all([
    db
      .select({
        status: orders.status,
        paymentIntentNo: orders.paymentIntentNo,
      })
      .from(orders)
      .where(eq(orders.orderNo, input.orderNo))
      .get(),
    db.select({ id: users.id }).from(users).where(eq(users.id, input.userId)).get(),
    db
      .select({ key: walletEvents.eventKey })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, walletEventKey('group-buy-refund', input.orderNo)))
      .get(),
  ]);

  if (!orderRow || orderRow.status === 'refunded' || gbRefundEvt) {
    await db
      .update(groupBuyMembers)
      .set({ status: 'refunded' })
      .where(and(eq(groupBuyMembers.id, input.memberId), eq(groupBuyMembers.status, 'paid')));
    return true;
  }
  if (
    orderRow.status === 'delivered' ||
    orderRow.status === 'paid' ||
    orderRow.status === 'upstream_pending'
  ) {
    await db
      .update(groupBuyMembers)
      .set({ status: 'fulfilled' })
      .where(and(eq(groupBuyMembers.id, input.memberId), eq(groupBuyMembers.status, 'paid')));
    return true;
  }
  if (orderRow.status === 'fulfillment_failed') {
    await db
      .update(groupBuyMembers)
      .set({ status: 'refunded' })
      .where(and(eq(groupBuyMembers.id, input.memberId), eq(groupBuyMembers.status, 'paid')));
    return true;
  }
  if (!userRow && ['processing', 'grouping'].includes(orderRow.status)) {
    const orderStillPending = exists(
      db
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.orderNo, input.orderNo), inArray(orders.status, ['processing', 'grouping'])))
    );
    const balKey = balanceOrderCouponKey(input.orderNo);
    const dirKey = directOrderCouponKey(input.orderNo);
    const balCoupon = db
      .select({ id: walletEvents.amount })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balKey));
    const dirCoupon = db
      .select({ id: walletEvents.amount })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, dirKey));
    const batchSteps = [
      db
        .update(coupons)
        .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
        .where(
          and(orderStillPending, or(eq(coupons.id, sql`(${balCoupon})`), eq(coupons.id, sql`(${dirCoupon})`)))
        ),
      db.delete(walletEvents).where(and(orderStillPending, inArray(walletEvents.eventKey, [balKey, dirKey]))),
      ...(orderRow.paymentIntentNo
        ? [
            db
              .update(coupons)
              .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
              .where(
                and(
                  orderStillPending,
                  eq(
                    coupons.id,
                    sql`(SELECT json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id') FROM ${paymentIntents} WHERE ${paymentIntents.intentNo} = ${orderRow.paymentIntentNo})`
                  )
                )
              ),
            db
              .update(paymentIntents)
              .set({ payloadJson: sql`json_remove(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')` })
              .where(and(orderStillPending, eq(paymentIntents.intentNo, orderRow.paymentIntentNo))),
          ]
        : []),
      db
        .update(groupBuyMembers)
        .set({ status: 'refunded' })
        .where(
          and(orderStillPending, eq(groupBuyMembers.id, input.memberId), eq(groupBuyMembers.status, 'paid'))
        ),
      db
        .update(orders)
        .set({ status: 'fulfillment_failed', upstreamError: input.reason })
        .where(and(eq(orders.orderNo, input.orderNo), inArray(orders.status, ['processing', 'grouping']))),
    ];
    await db.batch(batchSteps as [(typeof batchSteps)[0], ...typeof batchSteps]);
    return true;
  }
  return false;
}
