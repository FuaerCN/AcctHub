import { roundCurrency } from '@shared/domain/money';
import type { SQL } from 'drizzle-orm';
import type { OrderRow, ProductRow } from '../../db/schema/index';
import type { Env } from '../../env';
import { sealDeliveryPayload } from '../../infra/credential-storage';
import type { AppDatabase } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { sendQueuedOrderEmails } from '../../infra/mail.outbox';
import { dispatchOpsNotification } from '../../infra/notify';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { readWalletEvent, walletEventKey } from '../account/wallet-event.repo';
import { getAgentLineageNode, settleOrderProfitDispatch } from '../agent/settlement.service';
import { rollbackBundleOrderClaimsRepo } from '../commerce/commerce.repo';
import { releaseClaimedCards } from '../fulfillment/fulfillment.repo';
import type { UnifiedFulfillmentResult } from '../fulfillment/fulfillment.service';
import { dispatchBusinessWebhookEvent } from '../webhooks/webhooks.service';
import {
  findClaimedCardsByOrderNoRepo,
  rollbackFlashSaleWithCheckpointRepo,
  rollbackPaidOrderStockWithCheckpointRepo,
  rollbackPaymentCouponUsage,
} from './payment.fulfill.repo';
import { updateOrderFulfillmentResult } from './payment.order.repo';
import type { PaymentFulfillLease } from './payment.repo';
import { postOrderFulfillmentFailure, refundDirectCollectFloorAtomicRepo } from './payment-posting.repo';
import { settleDirectCollectUpstreamProfits } from './tenant-payment.service';

/** 异步支付单无法履约时的统一资金与订单状态补偿记账 */
export async function compensateAsyncOrderFailure(
  db: AppDatabase,
  input: {
    orderNo: string;
    userId: number | null;
    cash: number;
    promo: number;
    status: 'refunded' | 'fulfillment_failed';
    reason: string;
    lease: PaymentFulfillLease;
    renewLease: () => Promise<void>;
  }
): Promise<void> {
  await input.renewLease();
  const applied = await postOrderFulfillmentFailure(db, {
    orderNo: input.orderNo,
    userId: input.userId,
    cash: input.cash,
    promo: input.promo,
    status: input.status,
    reason: input.reason,
    lease: input.lease,
  });
  if (!applied) {
    throw Errors.conflict('支付订单补偿条件已变更');
  }
}

/** 异步支付成交后发生缺货/规格失效时的全链路库存、秒杀、套餐子品、直收底价与优惠券回滚 */
export async function compensateAsyncPostPayOutOfStock(
  env: Env,
  db: AppDatabase,
  input: {
    order: OrderRow;
    qty: number;
    totalAmount: number;
    promoOutstanding: number;
    priorCardClaims: Awaited<ReturnType<typeof findClaimedCardsByOrderNoRepo>>;
    lease: PaymentFulfillLease;
    guard: SQL | undefined;
    renewLease: () => Promise<void>;
    reason: string;
  }
): Promise<void> {
  const { order, qty, totalAmount, promoOutstanding, priorCardClaims, lease, guard, renewLease, reason } =
    input;
  const orderNo = order.orderNo;

  await renewLease();
  const rolledFlash = await rollbackFlashSaleWithCheckpointRepo(db, { productId: order.productId, lease });
  const rolledLocalStock = await rollbackPaidOrderStockWithCheckpointRepo(db, {
    productId: order.productId,
    qty,
    lease,
  });
  const rolledBundle = await rollbackBundleOrderClaimsRepo(db, orderNo, guard);

  if (order.settlementMode === 'tenant_direct_collect' && order.agentId && Number(order.agentId) > 0) {
    const seller = await getAgentLineageNode(env, Number(order.agentId));
    if (seller) {
      await refundDirectCollectFloorAtomicRepo(db, {
        orderNo,
        sellingUserId: seller.user_id,
        lease,
      });
    }
  }

  const liveClaimedCards = await findClaimedCardsByOrderNoRepo(db, orderNo);
  const claimedCardIds = Array.from(
    new Set([...priorCardClaims.map((card) => card.id), ...liveClaimedCards.map((card) => card.id)])
  );
  await releaseClaimedCards(db, claimedCardIds, orderNo, guard);
  if (claimedCardIds.length > 0 || rolledBundle || rolledFlash || rolledLocalStock) {
    const ownerId = Number(order.productOwnerAgentId || 0);
    bumpEdgeCacheVersion(ownerId > 0 ? { scope: 'catalog', tenantAgentId: ownerId } : { scope: 'catalog' });
  }
  if (order.couponCode) {
    await rollbackPaymentCouponUsage(db, lease);
  }

  if (order.settlementMode === 'tenant_direct_collect') {
    await compensateAsyncOrderFailure(db, {
      orderNo,
      userId: order.userId,
      cash: 0,
      promo: promoOutstanding,
      status: 'fulfillment_failed',
      reason: `分站直收订单付款后无法履约，需原收款渠道退款或人工补发：${reason}`,
      lease,
      renewLease,
    });
  } else if (order.userId && totalAmount > 0) {
    await compensateAsyncOrderFailure(db, {
      orderNo,
      userId: order.userId,
      cash: totalAmount,
      promo: promoOutstanding,
      status: 'refunded',
      reason: `已自动退回站内余额：${reason}`,
      lease,
      renewLease,
    });
  } else if (order.userId && promoOutstanding >= 0.01) {
    await compensateAsyncOrderFailure(db, {
      orderNo,
      userId: order.userId,
      cash: 0,
      promo: promoOutstanding,
      status: 'refunded',
      reason: `已原路退回推广消费金：${reason}`,
      lease,
      renewLease,
    });
  } else {
    await compensateAsyncOrderFailure(db, {
      orderNo,
      userId: order.userId,
      cash: 0,
      promo: 0,
      status: 'fulfillment_failed',
      reason: `付款后需客服补发或退款：${reason}`,
      lease,
      renewLease,
    });
  }

  void dispatchOpsNotification(env, 'upstream_alert', '异步付款后自动退款/异常预警', [
    `订单号：${orderNo}`,
    `商品：${order.productTitle} × ${qty}`,
    `实付金额：¥${totalAmount.toFixed(2)}`,
    `原因：${reason}`,
  ]);
}

/** 异步支付单履约成功后执行延迟分润派发、终态加密落库、边缘缓存刷新及邮件/Webhook 广播 */
export async function finalizeAndNotifyPaidAsyncOrder(
  env: Env,
  db: AppDatabase,
  input: {
    order: OrderRow;
    product: ProductRow | null;
    selectedSpecName: string;
    specId: string;
    qty: number;
    totalAmount: number;
    email: string;
    fulfill: UnifiedFulfillmentResult;
    resolvedMainUnitPrice: number;
    buyerWholesaleAgentId: number;
    lease: PaymentFulfillLease;
    guard: SQL | undefined;
    renewLease: () => Promise<void>;
  }
): Promise<void> {
  const {
    order,
    product,
    selectedSpecName,
    specId,
    qty,
    totalAmount,
    email,
    fulfill,
    resolvedMainUnitPrice,
    buyerWholesaleAgentId,
    lease,
    guard,
    renewLease,
  } = input;
  const orderNo = order.orderNo;
  const baseMainTotal = Number((resolvedMainUnitPrice * qty).toFixed(2));
  let commissionAmount = Number(order.commissionAmount || 0);
  const sellingAgentId = order.agentId ? Number(order.agentId) : 0;
  const effectiveProductOwner = Number(order.productOwnerAgentId || product?.ownerAgentId || 0);

  if ((fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') && commissionAmount === 0) {
    if (order.settlementMode === 'tenant_direct_collect') {
      if (effectiveProductOwner === 0 && sellingAgentId > 0) {
        const floorDebit = await readWalletEvent(db, walletEventKey('direct-collect-floor', orderNo));
        const floorAmount = roundCurrency(Number(floorDebit?.amount ?? 0));
        if (floorAmount > 0) {
          await renewLease();
          commissionAmount = await settleDirectCollectUpstreamProfits(env, {
            orderNo,
            sellingAgentId,
            baseMainTotal,
            floorAmount,
            unitMainPrice: resolvedMainUnitPrice,
            quantity: qty,
          });
        }
      }
    } else {
      await renewLease();
      commissionAmount = await settleOrderProfitDispatch({
        env,
        orderNo,
        productOwnerAgentId: effectiveProductOwner,
        buyerWholesaleAgentId,
        sellingAgentId,
        baseMainTotal,
        totalAmount,
        guard,
        unitMainPrice: resolvedMainUnitPrice,
        quantity: qty,
      });
    }
  }

  const deliveredPayload = fulfill.deliveredLines.join('\n');
  await renewLease();
  const finalized = await updateOrderFulfillmentResult(
    db,
    orderNo,
    {
      status: fulfill.orderStatus,
      deliveredPayload: await sealDeliveryPayload(env, orderNo, deliveredPayload),
      commissionAmount,
      fulfillmentSource: fulfill.fulfillmentSource,
      upstreamSourceId: fulfill.upstreamSourceId,
      upstreamOrderNo: fulfill.upstreamOrderNo,
      upstreamCostTotal: fulfill.upstreamCostTotal,
      upstreamStatus: fulfill.upstreamStatus,
      upstreamError: fulfill.upstreamError,
    },
    lease
  );
  if (!finalized) throw Errors.conflict('订单履约状态已变更');

  bumpEdgeCacheVersion(
    effectiveProductOwner > 0
      ? { scope: 'catalog', tenantAgentId: effectiveProductOwner }
      : { scope: 'catalog' }
  );

  if (fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') {
    await settleAffiliateRewardForOrder(env, orderNo);
    await dispatchBusinessWebhookEvent(
      env,
      fulfill.orderStatus === 'delivered' ? 'order.delivered' : 'order.created',
      {
        order_no: orderNo,
        public_order_no: order.publicOrderNo || orderNo,
        product_id: order.productId,
        product_title: order.productTitle,
        spec_id: specId,
        quantity: qty,
        total_amount: totalAmount,
        contact_email: email,
        status: fulfill.orderStatus,
        custom_inputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
      }
    ).catch(() => undefined);
    if (order.publicOrderNo) {
      await sendQueuedOrderEmails(env, order.agentId ?? 0, order.publicOrderNo).catch(() => undefined);
    }
  }

  void dispatchOpsNotification(env, 'new_order', '异步收银台付款成交', [
    `订单号：${orderNo}`,
    `支付方式：${order.paymentMethod}`,
    `商品：${order.productTitle} (${selectedSpecName}) × ${qty}`,
    `实付：¥${totalAmount.toFixed(2)}`,
    `状态：${fulfill.orderStatus}`,
  ]);
}
