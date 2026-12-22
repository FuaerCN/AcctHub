import type { adminManualConfirmOrderSchema } from '@shared/contracts/risk.contract';
import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import { roundCurrency } from '@shared/domain/money';
import { canBuyAtAgentPrice } from '@shared/domain/pricing';
import type { z } from 'zod';
import type { ProductSpec } from '../../db/types';
import type { Env } from '../../env';
import { type AuditActorContext, recordAdminAudit } from '../../infra/audit';
import { sealDeliveryPayload } from '../../infra/credential-storage';

type AdminManualConfirmOrderInput = z.infer<typeof adminManualConfirmOrderSchema>;

import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { dispatchOrderDeliveryEmail } from '../../infra/mail';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { readWalletEvent, walletEventKey } from '../account/wallet-event.repo';
import { getAgentLineageNode, settleOrderProfitDispatch } from '../agent/settlement.service';
import { findUserById } from '../auth/auth.repo';
import { rollbackBundleOrderClaimsRepo } from '../commerce/commerce.repo';
import {
  checkOrderAvailabilityWithBundle,
  executeBundleFulfillment,
  fulfillSelectedCardAtomically,
} from '../commerce/commerce-checkout.helper';
import { findGroupBuySessionByIdRepo } from '../commerce/group-buy.repo';
import { commitPaidGroupBuyOrder } from '../commerce/group-buy.service';
import { executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import {
  balanceOrderFlashSaleKey,
  balanceOrderRiskGroupBuyKey,
  buildClearImmediateRiskFlashSaleStatement,
  claimDirectOrderCoupon,
  claimImmediateOrderFlashSaleRepo,
  directOrderCouponKey,
  postBalanceOrderStock,
  readImmediateRiskFlashSaleMarkerRepo,
  readImmediateRiskSelectedCardIdRepo,
  rollbackDirectOrderCoupon,
  rollbackImmediateOrderFlashSaleRepo,
  rollbackLocalOrderStockCheckpointRepo,
} from '../orders/orders.balance-recovery.repo';
import { findActiveAgentByUserIdForOrder, findActiveCouponForOrder } from '../orders/orders.repo';
import { balanceOrderCouponKey } from '../orders/orders.wallet.repo';
import { findExistingUpstreamOrderForLocalNoRepo } from '../payment/payment.fulfill.repo';
import { findOrderByNo, findProductById, resolveSiteBrandName } from '../payment/payment.order.repo';
import { refundDirectCollectFloorAtomicRepo } from '../payment/payment-posting.repo';
import {
  deductAgentDirectCollectFloorAtomic,
  settleDirectCollectUpstreamProfits,
} from '../payment/tenant-payment.service';
import {
  clearRefundedDirectCollectFloorEventsRepo,
  completeAdminOrderFulfillRepo,
  findPaymentIntentByNoRepo,
  lockOrderForAdminFulfillCasRepo,
  restoreOrderStatusRepo,
} from './admin.orders-cards.repo';

export { getAdminOrderDetail, searchAdminOrders } from './admin.orders-query.service';

/** 内部通用：将待发/待审/掉单推进为自动发卡或人工发货交付，并结清代理分润与发卡邮件 */
async function executeAdminOrderFulfill(
  env: Env,
  actor: AuditActorContext,
  orderNo: string,
  originUrl: string,
  options: {
    allowedStatuses: string[];
    manualPayload?: string;
    note?: string;
    actionName: string;
  }
) {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order) throw Errors.notFound('订单不存在');
  if (!options.allowedStatuses.includes(order.status)) {
    throw Errors.conflict(`订单当前状态为 ${order.status}，不支持该操作`);
  }

  if (Number(order.productOwnerAgentId || 0) !== 0) {
    throw Errors.forbidden('分站私有商品订单归属对应分站独立履约，不支持在主站总控直接发货覆写');
  }
  const product = await findProductById(db, order.productId);
  const qty = Math.max(1, Number(order.quantity || 1));
  const manualText = (options.manualPayload || '').trim();
  if (!manualText && (!product || product.deliveryType === 'manual')) {
    throw Errors.validation('人工发货商品或已下架商品必须显式填写交付凭证内容');
  }

  // CAS 锁单至 processing 防止多管理员并发重复放行/补发，异常路径必须恢复原状态防止僵死
  const locked = await lockOrderForAdminFulfillCasRepo(db, order.orderNo, options.allowedStatuses);
  if (!locked) throw Errors.conflict('订单状态已被其他操作并发变更，请刷新后重试');

  let finalStatus = 'delivered';
  let deliveredPlain = manualText;
  let fulfillmentSource: 'local' | 'upstream' = 'local';
  let upstreamSourceId: number | null = null;
  let upstreamOrderNo = '';
  let upstreamCostTotal = 0;
  let upstreamStatus = 'none';
  let upstreamError = '';
  let completedWritten = false;
  let flashClaimedHere = false;
  let couponClaimedHere = false;
  let floorDeductedHere = false;
  let floorSellerUserId = 0;
  let floorAmount = 0;

  try {
    // 1. 读取支付单快照（含主站单价、秒杀标记、预选卡密、强制上游标记与 B2B 批采代理 ID）
    const intent = order.paymentIntentNo ? await findPaymentIntentByNoRepo(db, order.paymentIntentNo) : null;
    const intentPayload = safeJsonParse<{
      buyer_wholesale_agent_id?: number;
      fulfill_flash_sale_claimed?: number;
      fulfill_coupon_id?: number;
      fulfillment?: {
        couponId?: number;
        specId?: string;
        stockMode?: string;
        deliveryType?: string;
        upstreamOnly?: boolean;
        mainUnitPrice?: number;
        isFlashSale?: boolean;
        flashSaleStartAt?: string;
        flashSaleEndAt?: string;
        groupBuyMode?: 'start' | 'join';
        groupBuyCode?: string;
        selectedCardId?: number;
      };
    }>(intent?.payloadJson || '{}', {});
    const fulfillmentSnap = intentPayload.fulfillment;

    // 2. 预解析商品规格、组合套餐与主站基准单价
    const specs = safeJsonParse<ProductSpec[]>(product?.specsJson || '[]', []);
    const spec = specs.find((s) => s.id === (order.specId || 'default')) ??
      specs[0] ?? {
        id: order.specId || 'default',
        name: order.specName || '标准版',
        price: Number(product?.basePrice ?? order.unitPrice),
      };
    const bundleItems = normalizeBundleItems(product?.bundleItemsJson);
    const resolvedMainUnitPrice =
      typeof fulfillmentSnap?.mainUnitPrice === 'number' && fulfillmentSnap.mainUnitPrice > 0
        ? fulfillmentSnap.mainUnitPrice
        : (spec?.price ?? order.unitPrice);
    const baseMainTotal = roundCurrency(resolvedMainUnitPrice * qty);
    const effectiveProductOwner = Number(order.productOwnerAgentId || product?.ownerAgentId || 0);
    const sellingAgentId = order.agentId ? Number(order.agentId) : 0;

    // 2.5 风控待审拼团单放行闭环：严禁将 1 份半价拼团单当成单人订单直接发卡，必须恢复入团/成团流程
    const riskGroupBuyEvt =
      !intent && !order.groupBuySessionId && order.status === 'risk_review'
        ? await readWalletEvent(db, balanceOrderRiskGroupBuyKey(order.orderNo))
        : undefined;
    const riskGroupBuyMode =
      fulfillmentSnap?.groupBuyMode ??
      (riskGroupBuyEvt ? (Number(riskGroupBuyEvt.amount) === -1 ? 'start' : 'join') : undefined);
    if (!manualText && !order.groupBuySessionId && riskGroupBuyMode) {
      if (!product || order.settlementMode === 'tenant_direct_collect' || product.ownerAgentId > 0) {
        throw Errors.conflict('该拼团待审订单商品或结算通道不支持拼团放行，请执行退款');
      }
      const buyerRow = order.userId ? await findUserById(db, order.userId) : null;
      if (!buyerRow) throw Errors.conflict('拼团待审订单关联会员不存在，请执行退款');
      const targetGbSession =
        !fulfillmentSnap?.groupBuyCode && riskGroupBuyEvt && Number(riskGroupBuyEvt.amount) > 0
          ? await findGroupBuySessionByIdRepo(db, Math.floor(Number(riskGroupBuyEvt.amount)))
          : null;
      const gbRes = await commitPaidGroupBuyOrder(env, db, {
        siteAgentId: sellingAgentId,
        product,
        specId: spec.id,
        orderNo: order.orderNo,
        user: { id: buyerRow.id, displayName: buyerRow.displayName, email: buyerRow.email },
        contactEmail: order.contactEmail,
        paidAmount: order.totalAmount,
        promoUsedAmount: Number(order.promoUsedAmount || 0),
        mode: riskGroupBuyMode,
        groupBuyCode: fulfillmentSnap?.groupBuyCode ?? targetGbSession?.code,
        originUrl,
        couponRollback: { kind: 'auto' },
      });
      await buildClearImmediateRiskFlashSaleStatement(db, order.orderNo);
      completedWritten = true;
      if (gbRes.refundedOnJoinConflict) {
        await recordAdminAudit(db, actor, {
          action: options.actionName,
          targetType: 'order',
          targetId: order.id,
          summary: `拼团待审订单 ${order.orderNo} 审核放行时场次已满员或过期，自动全额退回站内余额并回滚优惠券（${order.status} → refunded）`,
          before: { status: order.status },
          after: { status: 'refunded', refunded_on_conflict: true },
        });
        return {
          ok: true,
          status: 'refunded' as const,
          refunded_on_conflict: true,
          message: gbRes.conflictMessage,
          delivered_payload: '',
        };
      }
      await recordAdminAudit(db, actor, {
        action: options.actionName,
        targetType: 'order',
        targetId: order.id,
        summary: `拼团待审订单 ${order.orderNo} 审核放行入团（${order.status} → ${gbRes.finalOrderStatus}）`,
        before: { status: order.status },
        after: { status: gbRes.finalOrderStatus, manual: false },
      });
      return { ok: true, status: gbRes.finalOrderStatus, delivered_payload: gbRes.deliveredPayload };
    }

    // 2.6 掉单人工补单（pending_payment / expired）若携带优惠券且尚未核销，必须原子扣减所属租户券额度防超发
    if (
      order.couponCode?.trim() &&
      ['pending_payment', 'expired'].includes(order.status) &&
      !intentPayload.fulfill_coupon_id
    ) {
      const [balCpnEvt, dirCpnEvt] = await Promise.all([
        readWalletEvent(db, balanceOrderCouponKey(order.orderNo)),
        readWalletEvent(db, directOrderCouponKey(order.orderNo)),
      ]);
      if (!balCpnEvt && !dirCpnEvt) {
        const matchedCoupon = await findActiveCouponForOrder(db, order.couponCode.trim(), sellingAgentId);
        const targetCouponId = fulfillmentSnap?.couponId ?? matchedCoupon?.id ?? 0;
        if (!targetCouponId) {
          throw Errors.conflict('该订单关联优惠券已失效或不存在，无法按折后价人工补单');
        }
        const claimedCpn = await claimDirectOrderCoupon(db, order.orderNo, targetCouponId, {
          skipExpiryCheck: order.status === 'pending_payment',
        });
        if (!claimedCpn) {
          throw Errors.conflict('该订单关联的限量优惠券已被抢完或已过期，无法补单放行');
        }
        couponClaimedHere = true;
      }
    }

    const [riskFlashMarker, riskSelectedCardId] =
      !intent && !order.groupBuySessionId && order.status === 'risk_review'
        ? await Promise.all([
            readImmediateRiskFlashSaleMarkerRepo(db, order.orderNo),
            readImmediateRiskSelectedCardIdRepo(db, order.orderNo),
          ])
        : [null, null];
    const effectiveSelectedCardId = fulfillmentSnap?.selectedCardId ?? riskSelectedCardId ?? undefined;

    // 3. 自动履约模式先预检库存（预选卡密单因自身软锁不走通用盲盒余量拦截，交由第 6 步按卡 ID 精准核验）
    let availability: Awaited<ReturnType<typeof checkOrderAvailabilityWithBundle>> | null = null;
    if (!manualText) {
      if (!product) {
        throw Errors.notFound('商品已被删除，无法自动扣库发卡，请改填自定义发货凭证');
      }
      availability = await checkOrderAvailabilityWithBundle(env, db, {
        product,
        selectedSpec: spec,
        specsCount: specs.length,
        qty,
        bundleItems,
      });
      if (
        (!effectiveSelectedCardId && !availability.available) ||
        (fulfillmentSnap?.upstreamOnly && !availability.hasHealthyUpstream)
      ) {
        throw Errors.conflict(availability.errorMessage || '当前库存不足，请先补货或填写人工发货内容');
      }
      if (fulfillmentSnap?.upstreamOnly) {
        availability.forceUpstreamOnly = true;
      }
    }

    // 4. 秒杀名额原子占位（幂等防重：风控拦截在秒杀占位之前，放行时需补扣额度并拦截跨场次秒杀穿透）
    const isFlashSaleOrder = fulfillmentSnap?.isFlashSale === true || riskFlashMarker !== null;
    const hasExpectedFlashStart =
      fulfillmentSnap?.flashSaleStartAt !== undefined || Boolean(riskFlashMarker?.hasRoundMarker);
    const effectiveFlashSaleStartAt = (
      fulfillmentSnap?.flashSaleStartAt ??
      riskFlashMarker?.flashSaleStartAt ??
      ''
    ).trim();
    const effectiveFlashSaleEndAt = (
      fulfillmentSnap?.flashSaleEndAt ||
      riskFlashMarker?.flashSaleEndAt ||
      ''
    ).trim();
    const currentFlashStart = (product?.flashSaleStartAt || '').trim();
    const currentFlashEnd = (product?.flashSaleEndAt || '').trim();

    if (
      product &&
      isFlashSaleOrder &&
      ['risk_review', 'pending_payment', 'expired'].includes(order.status) &&
      !intentPayload.fulfill_flash_sale_claimed
    ) {
      const startRotated = Boolean(hasExpectedFlashStart && currentFlashStart !== effectiveFlashSaleStartAt);
      const endRotated = Boolean(effectiveFlashSaleEndAt && currentFlashEnd !== effectiveFlashSaleEndAt);
      const campaignRotated = startRotated || endRotated;
      if (campaignRotated) {
        throw Errors.conflict('原限时秒杀场次已切换结束，无法占用当前场次秒杀名额放行');
      }
      const existingFlashEvent = await readWalletEvent(db, balanceOrderFlashSaleKey(order.orderNo));
      if (!existingFlashEvent) {
        const claimedFlash = await claimImmediateOrderFlashSaleRepo(db, order.orderNo, {
          productId: product.id,
          quantity: qty,
          skipTimeWindowCheck: order.status !== 'expired',
          expectedFlashSaleStartAt: hasExpectedFlashStart ? effectiveFlashSaleStartAt : undefined,
          expectedFlashSaleEndAt: effectiveFlashSaleEndAt || undefined,
        });
        if (!claimedFlash) {
          throw Errors.conflict('限时秒杀名额已抢空，无法放行');
        }
        flashClaimedHere = true;
      }
    }

    // 5. 分站直收平台代销商品：放行前原子扣取站长拿货底价（支持已退底价订单清理旧事件对后重扣）
    if (
      order.settlementMode === 'tenant_direct_collect' &&
      effectiveProductOwner === 0 &&
      sellingAgentId > 0
    ) {
      const debitKey = walletEventKey('direct-collect-floor', order.orderNo);
      const refundKey = walletEventKey('direct-collect-floor-refund', order.orderNo);
      const [existingDebit, existingRefund] = await Promise.all([
        readWalletEvent(db, debitKey),
        readWalletEvent(db, refundKey),
      ]);
      if (existingDebit && !existingRefund) {
        floorAmount = roundCurrency(Number(existingDebit.amount || 0));
        const sellerNode = await getAgentLineageNode(env, sellingAgentId);
        floorSellerUserId = sellerNode?.user_id ?? 0;
      } else {
        if (existingDebit && existingRefund) {
          // 上次放行因并发缺货等异常已原子退还底价，需在 processing 锁内清除已借已还旧事件对后再重扣
          await clearRefundedDirectCollectFloorEventsRepo(db, order.orderNo);
        }
        const funding = await deductAgentDirectCollectFloorAtomic(env, db, {
          orderNo: order.orderNo,
          sellingAgentId,
          baseMainTotal,
          totalAmount: order.totalAmount,
        });
        if (!funding.funded) {
          throw Errors.insufficientBalance(
            `分站站长平台余额不足以支付拿货底价 ¥${funding.floorAmount.toFixed(2)}，无法放行`
          );
        }
        floorDeductedHere = funding.floorAmount > 0;
        floorSellerUserId = funding.sellerUserId;
        floorAmount = funding.floorAmount;
      }
    }

    // 6. 执行自动发卡 / 选卡 / 组合套餐履约（全程落盘本地库存断点，支持落盘冲突时 100% 逆向回滚）
    if (!manualText && product && availability) {
      const postLocalStock = (mode: 'cards' | 'seats' | 'manual') =>
        postBalanceOrderStock(db, order.orderNo, {
          productId: product.id,
          quantity: qty,
          mode,
        });
      const fulfill = effectiveSelectedCardId
        ? await fulfillSelectedCardAtomically(env, db, {
            orderNo: order.orderNo,
            productId: product.id,
            productOwnerAgentId: product.ownerAgentId,
            specId: spec.id,
            selectedCardId: effectiveSelectedCardId,
            postLocalStock,
          })
        : bundleItems.length > 0
          ? await executeBundleFulfillment(env, db, {
              orderNo: order.orderNo,
              productId: product.id,
              bundleOwnerAgentId: product.ownerAgentId,
              bundleItems,
              qty,
              contactEmail: order.contactEmail,
              originUrl,
              postLocalStock,
            })
          : await executeUnifiedFulfillment(env, {
              orderNo: order.orderNo,
              channel: 'web',
              paymentMethod: order.paymentMethod || 'manual',
              productId: product.id,
              productOwnerAgentId: product.ownerAgentId,
              productTitle: order.productTitle,
              spec,
              specsCount: specs.length,
              quantity: qty,
              stockMode: product.stockMode || 'cards',
              deliveryType: 'auto',
              contactEmail: order.contactEmail,
              totalAmount: order.totalAmount,
              originUrl,
              customInputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
              availability,
              postLocalStock,
            });
      if (!fulfill.ok) {
        throw Errors.conflict(fulfill.conflictError || '自动出卡失败');
      }
      finalStatus = fulfill.orderStatus;
      deliveredPlain = fulfill.deliveredLines.join('\n');
      fulfillmentSource = fulfill.fulfillmentSource;
      upstreamSourceId = fulfill.upstreamSourceId;
      upstreamOrderNo = fulfill.upstreamOrderNo;
      upstreamCostTotal = fulfill.upstreamCostTotal;
      upstreamStatus = fulfill.upstreamStatus;
      upstreamError = fulfill.upstreamError;
    }

    // 7. 结算代理供应链分润（直收按 b2b_api 派发上级极差；非直收按零售或代理批采分润）
    let commissionAmount = Number(order.commissionAmount || 0);
    if (commissionAmount === 0 && (finalStatus === 'delivered' || finalStatus === 'paid')) {
      if (order.settlementMode === 'tenant_direct_collect') {
        if (effectiveProductOwner === 0 && sellingAgentId > 0 && floorAmount > 0) {
          commissionAmount = await settleDirectCollectUpstreamProfits(env, {
            orderNo: order.orderNo,
            sellingAgentId,
            baseMainTotal,
            floorAmount,
            unitMainPrice: resolvedMainUnitPrice,
            quantity: qty,
          });
        }
      } else {
        let buyerWholesaleAgentId = Number(intentPayload.buyer_wholesale_agent_id || 0);
        if (
          buyerWholesaleAgentId === 0 &&
          !order.groupBuySessionId &&
          effectiveProductOwner === 0 &&
          order.userId
        ) {
          const buyerAgent = await findActiveAgentByUserIdForOrder(db, order.userId);
          if (buyerAgent && canBuyAtAgentPrice(sellingAgentId || null, buyerAgent)) {
            buyerWholesaleAgentId = buyerAgent.id;
          }
        }
        commissionAmount = await settleOrderProfitDispatch({
          env,
          orderNo: order.orderNo,
          productOwnerAgentId: effectiveProductOwner,
          buyerWholesaleAgentId,
          sellingAgentId,
          baseMainTotal,
          totalAmount: order.totalAmount,
          unitMainPrice: resolvedMainUnitPrice,
          quantity: qty,
        });
      }
    }

    if (finalStatus === 'delivered' && !deliveredPlain.trim()) {
      throw Errors.conflict('交付凭证为空，已中止置为已交付状态，请填写有效人工发货凭证后重试');
    }
    const sealed = await sealDeliveryPayload(env, order.orderNo, deliveredPlain);
    const finalized = await completeAdminOrderFulfillRepo(db, order.orderNo, {
      status: finalStatus,
      deliveredPayload: sealed,
      ...(finalStatus === 'delivered' ? { deliveredAt: order.deliveredAt || new Date().toISOString() } : {}),
      commissionAmount,
      fulfillmentSource,
      upstreamSourceId,
      upstreamOrderNo,
      upstreamCostTotal,
      upstreamStatus,
      upstreamError,
      riskNote: options.note
        ? `${order.riskNote ? `${order.riskNote} | ` : ''}[审核处理] ${options.note}`
        : order.riskNote,
    });
    if (!finalized) {
      throw Errors.conflict('订单状态已被并发变更或存在在途退款，无法完成发货写入');
    }
    completedWritten = true;
  } catch (err) {
    if (!completedWritten) {
      const upAttempt = await findExistingUpstreamOrderForLocalNoRepo(db, order.orderNo).catch(() => null);
      if (!upAttempt && product) {
        await rollbackBundleOrderClaimsRepo(db, order.orderNo).catch(() => false);
        await rollbackLocalOrderStockCheckpointRepo(db, {
          orderNo: order.orderNo,
          productId: product.id,
          quantity: qty,
        }).catch(() => undefined);
      }
      // 必须先于 restoreOrderStatusRepo 在 processing 态内原子退还本轮扣取的直收底价与秒杀名额
      if (floorDeductedHere && floorSellerUserId > 0) {
        await refundDirectCollectFloorAtomicRepo(db, {
          orderNo: order.orderNo,
          sellingUserId: floorSellerUserId,
        }).catch(() => undefined);
      }
      if (flashClaimedHere && product) {
        await rollbackImmediateOrderFlashSaleRepo(db, order.orderNo, product.id).catch(() => undefined);
      }
      if (couponClaimedHere) {
        await rollbackDirectOrderCoupon(db, order.orderNo).catch(() => undefined);
      }
      await restoreOrderStatusRepo(db, order.orderNo, order.status).catch(() => undefined);
    }
    throw err;
  }

  if (finalStatus === 'delivered' || finalStatus === 'paid') {
    await settleAffiliateRewardForOrder(env, order.orderNo).catch(() => undefined);
    const brandName = await resolveSiteBrandName(db, order.agentId ?? 0);
    await dispatchOrderDeliveryEmail(env, {
      ownerAgentId: order.agentId ?? 0,
      brandName,
      toEmail: order.contactEmail,
      orderNo: order.publicOrderNo || order.orderNo,
      productTitle: order.productTitle,
      specName: order.specName,
      quantity: qty,
      totalAmount: order.totalAmount,
      deliveredPayload: deliveredPlain,
      warrantySummary: order.warrantySummary || undefined,
      lookupUrl: order.lookupUrl || `${originUrl}/orders`,
      scene: 'order_delivery',
    }).catch(() => undefined);
  }

  await recordAdminAudit(db, actor, {
    action: options.actionName,
    targetType: 'order',
    targetId: order.id,
    summary: `订单 ${order.orderNo} 执行${manualText ? '人工发货' : '审核自动发卡'}（${order.status} → ${finalStatus}）${options.note ? `：${options.note}` : ''}`,
    before: { status: order.status },
    after: { status: finalStatus, manual: Boolean(manualText) },
  });

  return { ok: true, status: finalStatus, delivered_payload: deliveredPlain };
}

/** 风控待审订单一键放行并立即自动发卡 */
export async function approveRiskOrder(
  env: Env,
  actor: AuditActorContext,
  orderNo: string,
  originUrl: string,
  note?: string
) {
  return executeAdminOrderFulfill(env, actor, orderNo, originUrl, {
    allowedStatuses: ['risk_review'],
    note: note || '风控人工审核通过放行',
    actionName: 'order.approve_risk',
  });
}

/** 人工发货交付 / 支付掉单人工核账补单 */
export async function manualConfirmAdminOrder(
  env: Env,
  actor: AuditActorContext,
  orderNo: string,
  originUrl: string,
  input: AdminManualConfirmOrderInput
) {
  return executeAdminOrderFulfill(env, actor, orderNo, originUrl, {
    allowedStatuses: ['pending_payment', 'expired', 'paid', 'fulfillment_failed', 'risk_review'],
    manualPayload: input.manual_payload,
    note: input.note || '总控人工发货/掉单补单',
    actionName: 'order.manual_confirm',
  });
}

export { exportAvailableProductCardsTxt, lookupAdminCardsByContent } from './admin.cards-tools.service';
