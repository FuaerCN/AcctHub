import { resolvePositiveUnitCost } from '@shared/domain/money';
import type { OrderWarrantyStatus } from '@shared/domain/warranty';
import type { ProductRow } from '../../db/schema/index';
import type { AuthUser, ProductSpec } from '../../db/types';
import type { Env, TenantContext } from '../../env';
import { readDeliveryPayload, sealDeliveryPayload } from '../../infra/credential-storage';
import type { AppDatabase } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { executePayment } from '../../infra/payment';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { getUserBalance } from '../account/wallet.repo';
import { settleOrderProfitDispatch } from '../agent/settlement.service';
import { rollbackBundleOrderClaimsRepo } from '../commerce/commerce.repo';
import {
  type checkOrderAvailabilityWithBundle,
  executeBundleFulfillment,
  finalizeInstantGroupBuyOrder,
  fulfillSelectedCardAtomically,
  type resolveCheckoutCommerceContext,
} from '../commerce/commerce-checkout.helper';
import { executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import { dispatchBusinessWebhookEvent } from '../webhooks/webhooks.service';
import {
  claimBalanceOrderCoupon,
  claimDirectOrderCoupon,
  claimImmediateOrderFlashSaleRepo,
  postBalanceOrderStock,
  rollbackDirectOrderCoupon,
  rollbackImmediateOrderFlashSaleRepo,
  rollbackLocalOrderStockCheckpointRepo,
} from './orders.balance-recovery.repo';
import { dispatchPostOrderNotifications } from './orders.notify';
import {
  finalizeProcessingOrderCas,
  releaseAbortedOrderSlotRepo,
  updateOrderSlotMetaRepo,
} from './orders.repo';
import { buildHeldRiskOrderResponse, evaluateAndHoldInstantOrderRisk } from './orders.risk-fee';
import {
  balanceOrderActive,
  postBalanceOrderDebit,
  renewBalanceOrder,
  requestImmediateOrderAbort,
} from './orders.wallet.repo';

/**
 * 执行零售即时支付闭环（站内余额 / 本地沙盒即时支付 / 全额推广金抵扣）：
 * 同步金额快照 → CAS 预占优惠券与余额 → 5 维风控闸 → 拼团/秒杀/选号/套餐履约 → 延迟分润与 CAS 终态。
 */
export async function executeInstantRetailOrder(
  env: Env,
  db: AppDatabase,
  params: {
    tenant: TenantContext;
    tenantAgentId: number | null;
    currentSiteAgentId: number;
    user: AuthUser | null;
    orderNo: string;
    publicNo: string;
    reqOrigin: string;
    buyerIp: string;
    email: string;
    paymentMethod: string;
    product: ProductRow;
    specs: ProductSpec[];
    selectedSpec: ProductSpec;
    effectiveProductTitle: string;
    qty: number;
    unitPrice: number;
    totalAmount: number;
    discountAmount: number;
    promoUsedAmount: number;
    couponIdClaimed: number | null;
    buyerAgentForWholesale: { id: number; parentAgentId: number | null } | null;
    stockMode: string;
    deliveryType: string;
    availability: Awaited<ReturnType<typeof checkOrderAvailabilityWithBundle>>;
    commerce: Awaited<ReturnType<typeof resolveCheckoutCommerceContext>>;
    customInputs?: Record<string, string>;
    orderWarranty: OrderWarrantyStatus;
  }
) {
  const {
    tenant,
    tenantAgentId,
    currentSiteAgentId,
    user,
    orderNo,
    publicNo,
    reqOrigin,
    buyerIp,
    email,
    product,
    specs,
    selectedSpec,
    effectiveProductTitle,
    qty,
    unitPrice,
    totalAmount,
    discountAmount,
    promoUsedAmount,
    couponIdClaimed,
    buyerAgentForWholesale,
    stockMode,
    deliveryType,
    availability,
    commerce,
    customInputs,
    orderWarranty,
  } = params;

  const catalogBumpTarget =
    product.ownerAgentId > 0
      ? ({ scope: 'catalog', tenantAgentId: product.ownerAgentId } as const)
      : ({ scope: 'catalog' } as const);
  const effectivePayMethod = totalAmount <= 0 && promoUsedAmount > 0 ? 'promo_balance' : params.paymentMethod;
  await updateOrderSlotMetaRepo(db, orderNo, {
    totalAmount,
    promoUsedAmount,
    paymentMethod: effectivePayMethod,
  });

  const fundedByBalance = effectivePayMethod === 'balance' && totalAmount > 0;
  let couponClaimed = false;
  if (!fundedByBalance && couponIdClaimed !== null) {
    couponClaimed = await claimDirectOrderCoupon(db, orderNo, couponIdClaimed);
    if (!couponClaimed) {
      await requestImmediateOrderAbort(db, orderNo);
      await releaseAbortedOrderSlotRepo(db, orderNo, 'processing');
      throw Errors.conflict('该优惠券刚刚已被抢完');
    }
  }

  let activeBalanceGuard: ReturnType<typeof balanceOrderActive> | undefined;
  const rollbackAllOnPreFulfillAbort = async () => {
    const claimedCouponId = couponClaimed ? (couponIdClaimed ?? undefined) : undefined;
    const compensated = await requestImmediateOrderAbort(db, orderNo, claimedCouponId, activeBalanceGuard);
    if (activeBalanceGuard) {
      return;
    }
    if (!compensated) {
      if (claimedCouponId !== undefined) await rollbackDirectOrderCoupon(db, orderNo);
      if (commerce.isFlashSaleActive) {
        await rollbackImmediateOrderFlashSaleRepo(db, orderNo, product.id).catch(() => undefined);
      }
      if (commerce.bundleItems.length > 0) {
        await rollbackBundleOrderClaimsRepo(db, orderNo).catch(() => undefined);
      }
      await rollbackLocalOrderStockCheckpointRepo(db, {
        orderNo,
        productId: product.id,
        quantity: qty,
      }).catch(() => undefined);
    }
    await releaseAbortedOrderSlotRepo(db, orderNo, 'processing').catch(() => undefined);
  };

  if (fundedByBalance) {
    if (!user) {
      await rollbackAllOnPreFulfillAbort();
      throw Errors.unauthorized('使用站内余额支付请先登录账号');
    }
    const deducted = await postBalanceOrderDebit(db, {
      orderNo,
      userId: user.id,
      amount: totalAmount,
      note: `购买「${effectiveProductTitle} (${selectedSpec.name}) × ${qty}」`,
    }).catch(async (error: unknown) => {
      await rollbackAllOnPreFulfillAbort();
      throw error;
    });
    if (!deducted) {
      await rollbackAllOnPreFulfillAbort();
      throw Errors.insufficientBalance(
        `站内余额不足（需 ¥${totalAmount.toFixed(2)}，当前余额 ¥${user.balance.toFixed(2)}），请先充值或切换在线支付。`
      );
    }
  }
  const guard = fundedByBalance ? balanceOrderActive(db, orderNo) : undefined;
  activeBalanceGuard = guard;
  const renewLease = guard ? () => renewBalanceOrder(db, orderNo) : undefined;
  if (
    guard &&
    couponIdClaimed !== null &&
    !(await claimBalanceOrderCoupon(db, orderNo, couponIdClaimed, guard))
  ) {
    await requestImmediateOrderAbort(db, orderNo, undefined, guard);
    throw Errors.conflict('该优惠券刚刚已被抢完');
  }

  const payRes =
    totalAmount > 0
      ? await executePayment(env, {
          method: effectivePayMethod,
          amount: totalAmount,
          orderNo,
          userBalance: user ? Math.max(user.balance, totalAmount) : undefined,
        })
      : { paid: true, transactionRef: `PROMO-${orderNo}`, message: '推广消费金全额抵扣' };
  if (!payRes.paid) {
    await rollbackAllOnPreFulfillAbort();
    throw Errors.insufficientBalance(payRes.message);
  }

  const riskCheck = await evaluateAndHoldInstantOrderRisk(env, db, {
    orderNo,
    buyerIp,
    contactEmail: email,
    goodsTotal: totalAmount,
    promoUsed: promoUsedAmount,
    quantity: qty,
    unitCost: resolvePositiveUnitCost(
      selectedSpec.cost_price,
      product.costPrice,
      product.upstreamCost,
      availability.bundleUnitCost
    ),
    usesUpstream:
      availability.forceUpstreamOnly || (stockMode === 'cards' && availability.localCardAvail < qty),
    isFlashSaleActive: commerce.isFlashSaleActive,
    flashSaleStartAt: product.flashSaleStartAt || '',
    flashSaleEndAt: product.flashSaleEndAt || '',
    riskGroupBuyMarker: commerce.groupBuyMode
      ? commerce.groupBuyMode === 'start'
        ? -1
        : (commerce.groupBuyTargetSessionId ?? 0)
      : undefined,
    selectedCardId: commerce.selectedCardId,
    guard,
    rollbackOnBlock: rollbackAllOnPreFulfillAbort,
  });
  if (riskCheck.held) {
    bumpEdgeCacheVersion(catalogBumpTarget);
    return buildHeldRiskOrderResponse({
      orderNo,
      publicNo,
      isLoggedIn: Boolean(user),
      productTitle: effectiveProductTitle,
      specName: selectedSpec.name,
      qty,
      unitPrice,
      totalAmount,
      discountAmount,
      promoUsedAmount,
      reason: riskCheck.reason,
      email,
      paymentMethod: effectivePayMethod,
      warranty: orderWarranty,
      balance: user ? await getUserBalance(db, user.id) : undefined,
    });
  }

  if (commerce.groupBuyMode && user) {
    const couponRollback = fundedByBalance
      ? ({ kind: 'balance_order' } as const)
      : couponClaimed && couponIdClaimed !== null
        ? ({ kind: 'direct', couponId: couponIdClaimed } as const)
        : undefined;
    const gbRes = await finalizeInstantGroupBuyOrder(env, db, {
      siteAgentId: currentSiteAgentId,
      product,
      specId: selectedSpec.id,
      specName: selectedSpec.name,
      effectiveProductTitle,
      orderNo,
      publicNo,
      user,
      email,
      qty,
      unitPrice,
      totalAmount,
      discountAmount,
      promoUsedAmount,
      paymentMethod: effectivePayMethod,
      paymentRef: payRes.transactionRef,
      paymentMessage: payRes.message,
      mode: commerce.groupBuyMode,
      groupBuyCode: commerce.groupBuyCode,
      originUrl: reqOrigin,
      warranty: orderWarranty,
      couponRollback,
      guard,
    });
    bumpEdgeCacheVersion(catalogBumpTarget);
    return gbRes;
  }

  if (
    commerce.isFlashSaleActive &&
    !(await claimImmediateOrderFlashSaleRepo(db, orderNo, {
      productId: product.id,
      quantity: qty,
      guard,
      expectedFlashSaleStartAt: (product.flashSaleStartAt || '').trim(),
      expectedFlashSaleEndAt: (product.flashSaleEndAt || '').trim() || undefined,
    }))
  ) {
    await rollbackAllOnPreFulfillAbort();
    throw Errors.conflict('限时秒杀名额刚刚已被抢空，已自动取消扣款');
  }

  const postLocalStock = (mode: 'cards' | 'seats' | 'manual') =>
    postBalanceOrderStock(db, orderNo, {
      productId: product.id,
      quantity: qty,
      mode,
      guard,
    });

  let fulfill: Awaited<ReturnType<typeof executeUnifiedFulfillment>>;
  try {
    fulfill = commerce.selectedCardId
      ? await fulfillSelectedCardAtomically(env, db, {
          orderNo,
          productId: product.id,
          productOwnerAgentId: product.ownerAgentId,
          specId: selectedSpec.id,
          selectedCardId: commerce.selectedCardId,
          guard,
          postLocalStock,
        })
      : commerce.bundleItems.length > 0
        ? await executeBundleFulfillment(env, db, {
            orderNo,
            productId: product.id,
            bundleOwnerAgentId: product.ownerAgentId,
            bundleItems: commerce.bundleItems,
            qty,
            contactEmail: email,
            originUrl: reqOrigin,
            guard,
            renewLease,
            postLocalStock,
          })
        : await executeUnifiedFulfillment(env, {
            orderNo,
            channel: 'web',
            paymentMethod: effectivePayMethod,
            productId: product.id,
            productOwnerAgentId: product.ownerAgentId,
            productTitle: effectiveProductTitle,
            spec: selectedSpec,
            specsCount: specs.length,
            quantity: qty,
            stockMode,
            deliveryType,
            contactEmail: email,
            totalAmount,
            originUrl: reqOrigin,
            customInputs,
            availability,
            guard,
            renewLease,
            postLocalStock,
          });
  } catch (err) {
    if (guard) {
      await requestImmediateOrderAbort(db, orderNo, undefined, guard).catch(() => undefined);
    } else {
      await rollbackAllOnPreFulfillAbort();
    }
    throw err;
  }

  if (!fulfill.ok) {
    await rollbackAllOnPreFulfillAbort();
    throw Errors.conflict(fulfill.conflictError || '履约失败，已自动取消扣款');
  }

  const baseMainTotal = Number((selectedSpec.price * qty).toFixed(2));
  let commissionAmount = 0;
  if (fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') {
    commissionAmount = await settleOrderProfitDispatch({
      env,
      orderNo,
      productOwnerAgentId: product.ownerAgentId,
      buyerWholesaleAgentId: buyerAgentForWholesale?.id ?? 0,
      sellingAgentId: tenantAgentId ?? 0,
      baseMainTotal,
      totalAmount,
      guard,
      unitMainPrice: selectedSpec.price,
      quantity: qty,
    });
  }

  const deliveredPayload = fulfill.deliveredLines.join('\n');
  const casRes = await finalizeProcessingOrderCas(
    db,
    orderNo,
    {
      commissionAmount,
      status: fulfill.orderStatus,
      deliveredPayload: await sealDeliveryPayload(env, orderNo, deliveredPayload),
      fulfillmentSource: fulfill.fulfillmentSource,
      upstreamSourceId: fulfill.upstreamSourceId,
      upstreamOrderNo: fulfill.upstreamOrderNo,
      upstreamCostTotal: fulfill.upstreamCostTotal,
      upstreamStatus: fulfill.upstreamStatus,
      upstreamError: fulfill.upstreamError,
    },
    { guard, clearStock: true }
  );
  if (!casRes.updated) {
    if (guard && casRes.current?.status === 'processing') {
      throw Errors.conflict('余额订单已交给后台恢复，请查询原订单');
    }
    const currentStatus = casRes.current?.status;
    if (currentStatus !== 'delivered' && currentStatus !== 'paid' && currentStatus !== 'upstream_pending') {
      if (commerce.bundleItems.length > 0) {
        await rollbackBundleOrderClaimsRepo(db, orderNo).catch(() => undefined);
      }
      await rollbackLocalOrderStockCheckpointRepo(db, {
        orderNo,
        productId: product.id,
        quantity: qty,
        allowRefunded: currentStatus === 'refunded',
      }).catch(() => undefined);
      if (commerce.isFlashSaleActive) {
        await rollbackImmediateOrderFlashSaleRepo(db, orderNo, product.id).catch(() => undefined);
      }
      if (!guard && couponClaimed) {
        await rollbackDirectOrderCoupon(db, orderNo).catch(() => undefined);
      }
      if (!guard && currentStatus === 'processing') {
        await releaseAbortedOrderSlotRepo(db, orderNo, 'processing').catch(() => undefined);
      }
      throw Errors.conflict('履约失败，已自动取消扣款');
    }
  }

  let finalStatus = casRes.updated ? fulfill.orderStatus : casRes.current?.status || fulfill.orderStatus;
  let finalPayload = casRes.updated
    ? deliveredPayload
    : await readDeliveryPayload(env, orderNo, casRes.current?.deliveredPayload || '');

  if (finalStatus === 'delivered' || finalStatus === 'paid') {
    await settleAffiliateRewardForOrder(env, orderNo).catch(() => undefined);
    const hookRes = await dispatchBusinessWebhookEvent(
      env,
      finalStatus === 'delivered' ? 'order.delivered' : 'order.created',
      {
        order_no: orderNo,
        public_order_no: publicNo,
        product_id: product.id,
        product_title: effectiveProductTitle,
        spec_id: selectedSpec.id,
        quantity: qty,
        total_amount: totalAmount,
        contact_email: email,
        status: finalStatus,
        custom_inputs: customInputs || {},
      }
    ).catch(() => ({ deliveredPayloadOverride: undefined }));
    if (hookRes.deliveredPayloadOverride) {
      finalStatus = 'delivered';
      finalPayload = hookRes.deliveredPayloadOverride;
    }
  }

  bumpEdgeCacheVersion(catalogBumpTarget);
  const updatedBalance = user ? await getUserBalance(db, user.id) : undefined;
  const mailDelivery = await dispatchPostOrderNotifications(env, db, {
    tenant,
    tenantAgentId,
    orderNo,
    publicNo,
    productId: product.id,
    productOriginalTitle: product.title,
    effectiveProductTitle,
    specId: selectedSpec.id,
    specName: selectedSpec.name,
    qty,
    totalAmount,
    paymentMethod: effectivePayMethod,
    email,
    orderStatus: finalStatus,
    stockMode,
    deliveryType,
  });

  return {
    order: {
      order_no: user ? orderNo : publicNo,
      public_order_no: publicNo,
      product_title: effectiveProductTitle,
      spec_name: selectedSpec.name,
      quantity: qty,
      unit_price: unitPrice,
      total_amount: totalAmount,
      discount_amount: discountAmount,
      promo_used_amount: promoUsedAmount,
      status: finalStatus,
      contact_email: email,
      payment_method: effectivePayMethod,
      ...(user ? { payment_reference: payRes.transactionRef } : {}),
      payment_message: payRes.message,
      delivered_payload: finalStatus === 'delivered' ? finalPayload : '',
      mail_delivery: mailDelivery,
      warranty: orderWarranty,
      created_at: new Date().toISOString(),
    },
    balance: updatedBalance,
  };
}
