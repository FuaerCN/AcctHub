import { evaluateFlashSale, normalizeBundleItems } from '@shared/domain/commerce-modes';
import { resolvePositiveUnitCost, roundCurrency } from '@shared/domain/money';
import type { ProductSpec } from '../../db/types';
import type { Env } from '../../env';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { dispatchOpsNotification } from '../../infra/notify';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { findUserById } from '../auth/auth.repo';
import {
  checkOrderAvailabilityWithBundle,
  executeBundleFulfillment,
  fulfillSelectedCardAtomically,
} from '../commerce/commerce-checkout.helper';
import { commitPaidGroupBuyOrder } from '../commerce/group-buy.service';
import { postPaidOrderStock } from '../fulfillment/fulfillment.repo';
import { executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import { holdAsyncOrderIfRisky } from '../orders/orders.risk-fee';
import {
  claimCouponUsageByCodeAtomic,
  claimFlashSaleWithCheckpointRepo,
  findClaimedCardsByOrderNoRepo,
} from './payment.fulfill.repo';
import { tryResumeExistingFulfillment } from './payment.fulfill-resume';
import {
  compensateAsyncOrderFailure,
  compensateAsyncPostPayOutOfStock,
  finalizeAndNotifyPaidAsyncOrder,
} from './payment.fulfillment-compensation';
import { findOrderByNo, findProductById, lockPendingOrderPaidAtomic } from './payment.order.repo';
import { type PaymentFulfillLease, paymentFulfillLeaseGuard } from './payment.repo';
import { getOutstandingPromoForOrder, reclaimLateOrderPromo } from './payment-posting.repo';
import { ensureDirectCollectFloorFunded } from './tenant-payment.service';

interface AsyncFulfillmentSnapshot {
  specId?: string;
  stockMode?: string;
  deliveryType?: string;
  upstreamOnly?: boolean;
  mainUnitPrice?: number;
  isFlashSale?: boolean;
  flashSaleStartAt?: string;
  flashSaleEndAt?: string;
  couponId?: number;
  groupBuyMode?: 'start' | 'join';
  groupBuyCode?: string;
  selectedCardId?: number;
}

/** 异步订单付款成功后扣库、限额核销优惠券、重扣已退推广金、发卡、结算延迟分润与退款补偿 */
export async function fulfillPaidAsyncOrder(
  env: Env,
  orderNo: string,
  extra: Record<string, unknown>,
  originUrl: string,
  options: {
    allowProcessingRecovery?: boolean;
    lease: PaymentFulfillLease;
    renewLease: () => Promise<void>;
  }
): Promise<void> {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order) {
    void dispatchOpsNotification(env, 'upstream_alert', '【高危L2】异步支付已成交但本地订单缺失', [
      `关联订单号：${orderNo}`,
      '处理建议：请立即排查订单落库记录或根据支付流水单号核实退款补单。',
    ]);
    throw Errors.notFound(`异步支付单关联订单不存在（${orderNo}）`);
  }

  const orderLocked = await lockPendingOrderPaidAtomic(db, orderNo, options);
  if (orderLocked.alreadyCompleted) {
    if (order.status === 'paid' || order.status === 'delivered') {
      await settleAffiliateRewardForOrder(env, orderNo);
    }
    return;
  }
  if (!orderLocked.locked) {
    throw Errors.conflict(
      `订单 ${orderNo} 当前状态为 ${orderLocked.previousStatus || order.status}，无法进入履约`
    );
  }

  const qty = Math.max(1, Number(order.quantity || 1));
  const totalAmount = Number(order.totalAmount || 0);
  const specId = order.specId || 'default';
  const email = order.contactEmail || '';
  const promoUsed = roundCurrency(Number(order.promoUsedAmount || 0));
  const { lease, renewLease } = options;
  const guard = paymentFulfillLeaseGuard(lease);
  const outstanding =
    order.userId && promoUsed > 0 ? await getOutstandingPromoForOrder(db, orderNo, order.userId) : 0;

  let promoOutstanding = Math.min(promoUsed, outstanding);
  if (promoUsed > 0 && promoOutstanding < promoUsed && orderLocked.previousStatus !== 'pending_payment') {
    const promoToReclaim = roundCurrency(promoUsed - promoOutstanding);
    await renewLease();
    if (
      !order.userId ||
      !(await reclaimLateOrderPromo(db, {
        orderNo,
        userId: order.userId,
        amount: promoToReclaim,
        lease,
      }))
    ) {
      const cash = order.userId ? totalAmount : 0;
      const status = cash > 0 ? 'refunded' : 'fulfillment_failed';
      await compensateAsyncOrderFailure(db, {
        orderNo,
        userId: order.userId,
        cash,
        promo: promoOutstanding,
        status,
        reason: '过期订单推广金无法重新扣减，已停止发货',
        lease,
        renewLease,
      });
      return;
    }
    promoOutstanding = promoUsed;
  }

  const fulfillmentSnapshot = extra.fulfillment as AsyncFulfillmentSnapshot | undefined;
  const product = await findProductById(db, order.productId);
  const priorCardClaims =
    orderLocked.previousStatus === 'processing' ? await findClaimedCardsByOrderNoRepo(db, orderNo) : [];

  const handlePostPayOutOfStock = (reason: string) =>
    compensateAsyncPostPayOutOfStock(env, db, {
      order,
      qty,
      totalAmount,
      promoOutstanding,
      priorCardClaims,
      lease,
      guard,
      renewLease,
      reason,
    });

  let fulfill =
    orderLocked.previousStatus === 'processing'
      ? await tryResumeExistingFulfillment(env, db, orderNo, qty, priorCardClaims, {
          product,
          specId,
          contactEmail: email,
          channel: 'web',
          selectedCardId: fulfillmentSnapshot?.selectedCardId,
        })
      : null;
  if (fulfill?.fulfillmentSource === 'local' && guard) {
    await renewLease();
    if (
      (await postPaidOrderStock(db, {
        intentNo: lease.intentNo,
        guard,
        productId: order.productId,
        quantity: qty,
        mode: 'cards',
      })) === null
    ) {
      throw Errors.conflict('本地卡密库存入账未完成');
    }
  }

  if (order.couponCode && !fulfill) {
    await renewLease();
    const claimed = await claimCouponUsageByCodeAtomic(db, order.couponCode, lease, {
      expectedCouponId: fulfillmentSnapshot?.couponId,
      enforceNotExpired: orderLocked.previousStatus === 'expired',
    });
    if (!claimed) {
      await handlePostPayOutOfStock(
        orderLocked.previousStatus === 'expired'
          ? '优惠券已失效、过期或已被抢完'
          : '限量优惠券名额在等待付款期间已被抢完'
      );
      return;
    }
  }

  if (!product && !fulfill) {
    await handlePostPayOutOfStock('商品已下架或不存在');
    return;
  }

  const specs = safeJsonParse<ProductSpec[]>(product?.specsJson || '[]', []);
  const selectedSpec =
    specs.find((s) => s.id === specId) ||
    (specs.length === 0 && specId === 'default'
      ? {
          id: specId,
          name: order.specName || '标准版',
          price: Number(product?.basePrice || order.unitPrice),
        }
      : undefined);

  if (!fulfill && product) {
    const alreadyClaimed = typeof extra.fulfill_local_stock === 'number';
    if (
      !selectedSpec ||
      (fulfillmentSnapshot &&
        (fulfillmentSnapshot.specId !== specId ||
          fulfillmentSnapshot.stockMode !== (product.stockMode || 'cards') ||
          fulfillmentSnapshot.deliveryType !== (product.deliveryType || 'auto')))
    ) {
      await handlePostPayOutOfStock('原订单规格已不可用，请人工核对履约或退款');
      return;
    }

    const bundleItems = normalizeBundleItems(product.bundleItemsJson);
    const availability = await checkOrderAvailabilityWithBundle(env, db, {
      product,
      selectedSpec,
      specsCount: specs.length,
      qty,
      bundleItems,
    });

    const localClaimsCompleteAvailability =
      bundleItems.length === 0 &&
      (product.stockMode || 'cards') === 'cards' &&
      product.deliveryType !== 'api_key' &&
      !availability.forceUpstreamOnly &&
      availability.localCardAvail + priorCardClaims.length >= qty;
    const hasSelectedCard = Boolean(fulfillmentSnapshot?.selectedCardId);
    if (
      !alreadyClaimed &&
      !hasSelectedCard &&
      ((!availability.available && !localClaimsCompleteAvailability) ||
        (fulfillmentSnapshot?.upstreamOnly && !availability.hasHealthyUpstream))
    ) {
      await handlePostPayOutOfStock(availability.errorMessage || '当前库存已被其他订单抢完');
      return;
    }
    if (fulfillmentSnapshot?.upstreamOnly) availability.forceUpstreamOnly = true;

    if (!alreadyClaimed && priorCardClaims.length === 0) {
      const unitCost = resolvePositiveUnitCost(
        selectedSpec.cost_price,
        product.costPrice,
        product.upstreamCost,
        availability.bundleUnitCost
      );
      const held = await holdAsyncOrderIfRisky(env, db, {
        orderNo,
        buyerIp: order.buyerIp || '',
        contactEmail: email,
        totalAmount,
        promoUsed: promoOutstanding,
        qty,
        unitCost,
        usesUpstream:
          availability.forceUpstreamOnly ||
          ((product.stockMode || 'cards') === 'cards' && availability.localCardAvail < qty),
        lease,
        renewLease,
      });
      if (held) return;
    }

    if (fulfillmentSnapshot?.groupBuyMode) {
      if (order.settlementMode === 'tenant_direct_collect' || product.ownerAgentId > 0) {
        await handlePostPayOutOfStock('分站私有或直收通道订单不支持拼团合租');
        return;
      }
      const buyerRow = order.userId ? await findUserById(db, order.userId) : null;
      if (!buyerRow) {
        await handlePostPayOutOfStock('拼团订单关联会员账号不存在或已失效，已中止发卡');
        return;
      }
      await commitPaidGroupBuyOrder(env, db, {
        siteAgentId: Number(order.agentId || 0),
        product,
        specId,
        orderNo,
        user: { id: buyerRow.id, displayName: buyerRow.displayName, email: buyerRow.email },
        contactEmail: email,
        paidAmount: totalAmount,
        promoUsedAmount: promoOutstanding,
        mode: fulfillmentSnapshot.groupBuyMode,
        groupBuyCode: fulfillmentSnapshot.groupBuyCode,
        originUrl,
        couponRollback: order.couponCode ? { kind: 'payment_intent', lease } : undefined,
        guard,
      });
      bumpEdgeCacheVersion({ scope: 'catalog' });
      return;
    }

    if (fulfillmentSnapshot?.isFlashSale) {
      const expectedFlashSaleStartAt =
        fulfillmentSnapshot.flashSaleStartAt !== undefined
          ? fulfillmentSnapshot.flashSaleStartAt.trim()
          : undefined;
      const liveFlashStartAt = (product.flashSaleStartAt || '').trim();
      const expectedFlashSaleEndAt = (fulfillmentSnapshot.flashSaleEndAt || '').trim();
      const liveFlashEndAt = (product.flashSaleEndAt || '').trim();
      const campaignRotated = Boolean(
        (expectedFlashSaleStartAt !== undefined && liveFlashStartAt !== expectedFlashSaleStartAt) ||
          (expectedFlashSaleEndAt && liveFlashEndAt !== expectedFlashSaleEndAt)
      );
      if (orderLocked.previousStatus === 'expired') {
        const liveFlash = evaluateFlashSale({
          flashSalePrice: product.flashSalePrice,
          flashSaleStartAt: product.flashSaleStartAt,
          flashSaleEndAt: product.flashSaleEndAt,
          flashSaleLimit: product.flashSaleLimit,
          flashSaleSold: product.flashSaleSold,
        });
        if (campaignRotated || liveFlash.status !== 'active') {
          await handlePostPayOutOfStock('订单已超时关闭且原限时秒杀活动已结束');
          return;
        }
      } else if (campaignRotated) {
        await handlePostPayOutOfStock('原限时秒杀场次已切换结束');
        return;
      }
      await renewLease();
      const claimedFlash = await claimFlashSaleWithCheckpointRepo(db, {
        productId: product.id,
        qty,
        lease,
        expectedFlashSaleStartAt,
        expectedFlashSaleEndAt: expectedFlashSaleEndAt || undefined,
      });
      if (!claimedFlash) {
        await handlePostPayOutOfStock('限时秒杀名额在付款期间已被抢空');
        return;
      }
    }

    if (order.settlementMode === 'tenant_direct_collect' && product.ownerAgentId === 0 && order.agentId) {
      const snapUnit = fulfillmentSnapshot?.mainUnitPrice;
      const baseMain = Number(
        ((typeof snapUnit === 'number' ? snapUnit : selectedSpec.price) * qty).toFixed(2)
      );
      const funded = await ensureDirectCollectFloorFunded(env, db, {
        orderNo,
        sellingAgentId: Number(order.agentId),
        baseMainTotal: baseMain,
        totalAmount,
        lease,
        renewLease,
      });
      if (!funded) {
        if (fulfillmentSnapshot?.isFlashSale) bumpEdgeCacheVersion({ scope: 'catalog' });
        return;
      }
    }

    const customInputs = safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {});
    const postLocalStock = guard
      ? (mode: 'cards' | 'seats' | 'manual') =>
          postPaidOrderStock(db, {
            intentNo: lease.intentNo,
            guard,
            productId: product.id,
            quantity: qty,
            mode,
          })
      : undefined;
    await renewLease();
    fulfill = fulfillmentSnapshot?.selectedCardId
      ? await fulfillSelectedCardAtomically(env, db, {
          orderNo,
          productId: product.id,
          productOwnerAgentId: product.ownerAgentId,
          specId,
          selectedCardId: fulfillmentSnapshot.selectedCardId,
          guard,
          alreadyClaimed,
          postLocalStock,
        })
      : bundleItems.length > 0
        ? await executeBundleFulfillment(env, db, {
            orderNo,
            productId: product.id,
            bundleOwnerAgentId: product.ownerAgentId,
            bundleItems,
            qty,
            contactEmail: email,
            originUrl,
            guard,
            renewLease,
            alreadyClaimed,
            postLocalStock,
          })
        : await executeUnifiedFulfillment(env, {
            orderNo,
            channel: 'web',
            paymentMethod: order.paymentMethod || 'epay',
            productId: product.id,
            productOwnerAgentId: product.ownerAgentId,
            productTitle: order.productTitle || product.title,
            spec: selectedSpec,
            specsCount: specs.length,
            quantity: qty,
            stockMode: product.stockMode || 'cards',
            deliveryType: product.deliveryType || 'auto',
            contactEmail: email,
            totalAmount,
            originUrl,
            customInputs,
            availability,
            priorCardClaims,
            guard,
            paymentStock: guard
              ? {
                  intentNo: lease.intentNo,
                  guard,
                  alreadyClaimed,
                  endSeat: alreadyClaimed ? Number(extra.fulfill_local_stock) : undefined,
                }
              : undefined,
            renewLease,
          });
  }

  if (!fulfill?.ok) {
    await handlePostPayOutOfStock(fulfill?.conflictError || '并发扣减卡密失败');
    return;
  }

  const snapshotUnitPrice = fulfillmentSnapshot?.mainUnitPrice;
  const resolvedMainUnitPrice =
    typeof snapshotUnitPrice === 'number' ? snapshotUnitPrice : (selectedSpec?.price ?? order.unitPrice);

  await finalizeAndNotifyPaidAsyncOrder(env, db, {
    order,
    product,
    selectedSpecName: selectedSpec?.name ?? order.specName,
    specId,
    qty,
    totalAmount,
    email,
    fulfill,
    resolvedMainUnitPrice,
    buyerWholesaleAgentId: Number(extra.buyer_wholesale_agent_id || 0),
    lease,
    guard,
    renewLease,
  });
}
