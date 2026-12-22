import { and, eq, exists, inArray, ne, type SQL, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import {
  coupons,
  groupBuyMembers,
  type OrderRow,
  paymentIntents,
  products,
  walletEvents,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { readWalletEvent } from '../account/wallet-event.repo';
import {
  balanceOrderFlashSaleKey,
  balanceOrderFlashSaleStartKey,
  buildClearImmediateRiskFlashSaleStatement,
  directOrderCouponKey,
  parseFlashSaleRoundMarker,
} from '../orders/orders.balance-recovery.repo';
import { balanceOrderCouponKey } from '../orders/orders.wallet.repo';

type Statement = BatchItem<'sqlite'>;
type OptionalStep = Statement | { statement: Statement; optional: true };

export interface RefundInventoryRollbackPlan {
  asyncFlashClaimedQty: number;
  asyncFlashStartAt: string | null;
  asyncFlashEndAt: string | null;
  instantFlashClaimedQty: number;
  instantFlashStartAt: string | null;
  instantFlashEndAt: string | null;
  asyncCouponId: number;
  instantBalanceCouponId: number;
  instantDirectCouponId: number;
  restoreManualStockQty: number;
}

const UNDELIVERED_REFUND_STATUSES = new Set([
  'paid',
  'upstream_pending',
  'fulfillment_failed',
  'risk_review',
  'awaiting_agent_funding',
]);

/** 预读未实际交付凭证订单在退款事务中需同步回补的秒杀名额、异步/即时优惠券用量与手动库存 */
export async function prepareRefundInventoryRollbackPlan(
  db: AppDatabase,
  order: OrderRow
): Promise<RefundInventoryRollbackPlan> {
  if (!UNDELIVERED_REFUND_STATUSES.has(order.status)) {
    return {
      asyncFlashClaimedQty: 0,
      asyncFlashStartAt: null,
      asyncFlashEndAt: null,
      instantFlashClaimedQty: 0,
      instantFlashStartAt: null,
      instantFlashEndAt: null,
      asyncCouponId: 0,
      instantBalanceCouponId: 0,
      instantDirectCouponId: 0,
      restoreManualStockQty: 0,
    };
  }

  const [intentSnap, instantFlashEvt, instantFlashStartRow, balCouponEvt, dirCouponEvt] = await Promise.all([
    order.paymentIntentNo
      ? db
          .select({
            flashQty: sql<number>`COALESCE(json_extract(${paymentIntents.payloadJson}, '$.fulfill_flash_sale_claimed'), 0)`,
            flashStartAt: sql<
              string | null
            >`coalesce(json_extract(${paymentIntents.payloadJson}, '$.fulfill_flash_sale_start_at'), json_extract(${paymentIntents.payloadJson}, '$.fulfillment.flashSaleStartAt'))`,
            flashEndAt: sql<
              string | null
            >`coalesce(json_extract(${paymentIntents.payloadJson}, '$.fulfill_flash_sale_end_at'), json_extract(${paymentIntents.payloadJson}, '$.fulfillment.flashSaleEndAt'))`,
            couponId: sql<number>`COALESCE(json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id'), 0)`,
          })
          .from(paymentIntents)
          .where(eq(paymentIntents.intentNo, order.paymentIntentNo))
          .get()
      : Promise.resolve(undefined),
    readWalletEvent(db, balanceOrderFlashSaleKey(order.orderNo)),
    db
      .select({ attemptId: walletEvents.attemptId })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderFlashSaleStartKey(order.orderNo)))
      .get(),
    readWalletEvent(db, balanceOrderCouponKey(order.orderNo)),
    readWalletEvent(db, directOrderCouponKey(order.orderNo)),
  ]);

  const asyncFlashClaimedQty = Math.max(0, Math.floor(Number(intentSnap?.flashQty ?? 0)));
  const asyncFlashStartAt =
    asyncFlashClaimedQty > 0 && intentSnap?.flashStartAt !== null && intentSnap?.flashStartAt !== undefined
      ? String(intentSnap.flashStartAt).trim()
      : null;
  const asyncFlashEndAt =
    asyncFlashClaimedQty > 0 && intentSnap?.flashEndAt !== null && intentSnap?.flashEndAt !== undefined
      ? String(intentSnap.flashEndAt).trim() || null
      : null;
  const instantFlashClaimedQty =
    asyncFlashClaimedQty > 0 ? 0 : Math.max(0, Math.floor(Number(instantFlashEvt?.amount ?? 0)));
  const instantRound =
    instantFlashClaimedQty > 0
      ? parseFlashSaleRoundMarker(instantFlashStartRow?.attemptId)
      : { startAt: null, endAt: null };
  const instantFlashStartAt = instantRound.startAt;
  const instantFlashEndAt = instantRound.endAt;
  const asyncCouponId = Math.max(0, Math.floor(Number(intentSnap?.couponId ?? 0)));
  const instantBalanceCouponId =
    asyncCouponId > 0 ? 0 : Math.max(0, Math.floor(Number(balCouponEvt?.amount ?? 0)));
  const instantDirectCouponId =
    asyncCouponId > 0 || instantBalanceCouponId > 0
      ? 0
      : Math.max(0, Math.floor(Number(dirCouponEvt?.amount ?? 0)));
  const restoreManualStockQty =
    order.status === 'paid' && order.fulfillmentSource === 'local'
      ? Math.max(0, Math.floor(Number(order.quantity || 0)))
      : 0;

  return {
    asyncFlashClaimedQty,
    asyncFlashStartAt,
    asyncFlashEndAt,
    instantFlashClaimedQty,
    instantFlashStartAt,
    instantFlashEndAt,
    asyncCouponId,
    instantBalanceCouponId,
    instantDirectCouponId,
    restoreManualStockQty,
  };
}

/** 构建嵌入 finishOrderRefund 单批原子事务的库存、秒杀名额、优惠券与拼团团员状态回补步骤 */
export function buildRefundInventoryRollbackSteps(
  db: AppDatabase,
  order: OrderRow,
  plan: RefundInventoryRollbackPlan,
  owned: SQL
): OptionalStep[] {
  const steps: OptionalStep[] = [];

  // 1. 异步支付单未交付退款：按 $.fulfill_flash_sale_claimed 断点精确回补 flash_sale_sold 并移除断点
  if (plan.asyncFlashClaimedQty > 0 && order.paymentIntentNo) {
    const intentCond = eq(paymentIntents.intentNo, order.paymentIntentNo);
    const hasFlashCheckpoint = exists(
      db
        .select({ id: paymentIntents.id })
        .from(paymentIntents)
        .where(
          and(
            intentCond,
            sql`json_extract(${paymentIntents.payloadJson}, '$.fulfill_flash_sale_claimed') = ${plan.asyncFlashClaimedQty}`
          )
        )
    );
    steps.push(
      {
        statement: db
          .update(products)
          .set({ flashSaleSold: sql`MAX(0, ${products.flashSaleSold} - ${plan.asyncFlashClaimedQty})` })
          .where(
            and(
              eq(products.id, order.productId),
              hasFlashCheckpoint,
              plan.asyncFlashStartAt !== null
                ? sql`trim(coalesce(${products.flashSaleStartAt}, '')) = ${plan.asyncFlashStartAt}`
                : undefined,
              plan.asyncFlashEndAt
                ? sql`trim(coalesce(${products.flashSaleEndAt}, '')) = ${plan.asyncFlashEndAt}`
                : undefined,
              owned
            )
          ),
        optional: true,
      },
      {
        statement: db
          .update(paymentIntents)
          .set({
            payloadJson: sql`json_remove(${paymentIntents.payloadJson}, '$.fulfill_flash_sale_claimed', '$.fulfill_flash_sale_start_at', '$.fulfill_flash_sale_end_at')`,
          })
          .where(and(intentCond, hasFlashCheckpoint, owned)),
        optional: true,
      }
    );
  }

  // 2. 即时支付单未交付退款：按 balance-order-flash-sale 事件精确回补秒杀名额并删事件
  if (plan.instantFlashClaimedQty > 0) {
    const flashKey = balanceOrderFlashSaleKey(order.orderNo);
    const hasFlashEvent = exists(
      db
        .select({ key: walletEvents.eventKey })
        .from(walletEvents)
        .where(and(eq(walletEvents.eventKey, flashKey), eq(walletEvents.amount, plan.instantFlashClaimedQty)))
    );
    steps.push(
      {
        statement: db
          .update(products)
          .set({ flashSaleSold: sql`MAX(0, ${products.flashSaleSold} - ${plan.instantFlashClaimedQty})` })
          .where(
            and(
              eq(products.id, order.productId),
              hasFlashEvent,
              plan.instantFlashStartAt !== null
                ? sql`trim(coalesce(${products.flashSaleStartAt}, '')) = ${plan.instantFlashStartAt}`
                : undefined,
              plan.instantFlashEndAt
                ? sql`trim(coalesce(${products.flashSaleEndAt}, '')) = ${plan.instantFlashEndAt}`
                : undefined,
              owned
            )
          ),
        optional: true,
      },
      {
        statement: db
          .delete(walletEvents)
          .where(
            and(
              inArray(walletEvents.eventKey, [flashKey, balanceOrderFlashSaleStartKey(order.orderNo)]),
              owned
            )
          ),
        optional: true,
      }
    );
  }

  // 3. 异步支付单未交付退款：若已核销优惠券（$.fulfill_coupon_id），同步回滚券使用次数
  if (plan.asyncCouponId > 0 && order.paymentIntentNo) {
    const intentCond = eq(paymentIntents.intentNo, order.paymentIntentNo);
    const hasCouponCheckpoint = exists(
      db
        .select({ id: paymentIntents.id })
        .from(paymentIntents)
        .where(
          and(
            intentCond,
            sql`json_extract(${paymentIntents.payloadJson}, '$.fulfill_coupon_id') = ${plan.asyncCouponId}`
          )
        )
    );
    steps.push(
      {
        statement: db
          .update(coupons)
          .set({ usedCount: sql`MAX(0, ${coupons.usedCount} - 1)` })
          .where(and(eq(coupons.id, plan.asyncCouponId), hasCouponCheckpoint, owned)),
        optional: true,
      },
      {
        statement: db
          .update(paymentIntents)
          .set({ payloadJson: sql`json_remove(${paymentIntents.payloadJson}, '$.fulfill_coupon_id')` })
          .where(and(intentCond, hasCouponCheckpoint, owned)),
        optional: true,
      }
    );
  }

  // 4. 即时余额/全额推广金/演示单未交付退款（risk_review / paid / fulfillment_failed）：按事件凭证回滚优惠券并删事件
  if (plan.instantBalanceCouponId > 0) {
    const cpnKey = balanceOrderCouponKey(order.orderNo);
    const hasCpnEvt = exists(
      db
        .select({ key: walletEvents.eventKey })
        .from(walletEvents)
        .where(and(eq(walletEvents.eventKey, cpnKey), eq(walletEvents.amount, plan.instantBalanceCouponId)))
    );
    steps.push(
      {
        statement: db
          .update(coupons)
          .set({ usedCount: sql`MAX(0, ${coupons.usedCount} - 1)` })
          .where(and(eq(coupons.id, plan.instantBalanceCouponId), hasCpnEvt, owned)),
        optional: true,
      },
      {
        statement: db.delete(walletEvents).where(and(eq(walletEvents.eventKey, cpnKey), owned)),
        optional: true,
      }
    );
  } else if (plan.instantDirectCouponId > 0) {
    const cpnKey = directOrderCouponKey(order.orderNo);
    const hasCpnEvt = exists(
      db
        .select({ key: walletEvents.eventKey })
        .from(walletEvents)
        .where(and(eq(walletEvents.eventKey, cpnKey), eq(walletEvents.amount, plan.instantDirectCouponId)))
    );
    steps.push(
      {
        statement: db
          .update(coupons)
          .set({ usedCount: sql`MAX(0, ${coupons.usedCount} - 1)` })
          .where(and(eq(coupons.id, plan.instantDirectCouponId), hasCpnEvt, owned)),
        optional: true,
      },
      {
        statement: db.delete(walletEvents).where(and(eq(walletEvents.eventKey, cpnKey), owned)),
        optional: true,
      }
    );
  }

  // 5. 人工发货商品（status === 'paid'，尚未向买家发出凭证）退款时按库存模式原子回补 manual_stock（兼容 manual / manual_stock）或拼车席位 seat_used 并回减 sales_count
  if (plan.restoreManualStockQty > 0) {
    steps.push({
      statement: db
        .update(products)
        .set({
          salesCount: sql`MAX(0, ${products.salesCount} - ${plan.restoreManualStockQty})`,
          manualStock: sql`CASE WHEN ${products.stockMode} IN ('manual', 'manual_stock') THEN ${products.manualStock} + ${plan.restoreManualStockQty} ELSE ${products.manualStock} END`,
          seatUsed: sql`CASE WHEN ${products.stockMode} = 'seats' THEN MAX(0, ${products.seatUsed} - ${plan.restoreManualStockQty}) ELSE ${products.seatUsed} END`,
        })
        .where(
          and(
            eq(products.id, order.productId),
            inArray(products.stockMode, ['manual', 'manual_stock', 'seats']),
            owned
          )
        ),
      optional: true,
    });
  }

  // 6. 若该订单关联拼团团员记录，原子同步团员状态为 refunded；并清理即时风控单秒杀/拼团标记
  steps.push(
    {
      statement: db
        .update(groupBuyMembers)
        .set({ status: 'refunded' })
        .where(
          and(eq(groupBuyMembers.orderNo, order.orderNo), ne(groupBuyMembers.status, 'refunded'), owned)
        ),
      optional: true,
    },
    {
      statement: buildClearImmediateRiskFlashSaleStatement(db, order.orderNo, owned),
      optional: true,
    }
  );

  return steps;
}
