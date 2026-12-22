import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import { roundCurrency } from '@shared/domain/money';
import type { Env } from '../../env';
import { sealDeliveryPayload } from '../../infra/credential-storage';
import { type AppDatabase, createDb } from '../../infra/db';
import { AppError, Errors } from '../../infra/errors';
import { safeJsonParse } from '../../infra/http';
import { sendQueuedOrderEmails } from '../../infra/mail.outbox';
import { dispatchOpsNotification } from '../../infra/notify';
import { bumpEdgeCacheVersion } from '../../infra/security';
import {
  accountCanPost,
  commitWalletEvent,
  readWalletEvent,
  walletEventKey,
  walletPosting,
} from '../account/wallet-event.repo';
import type { ActiveAgentContext } from '../agent/agent.guard';
import { getAgentLineageNode, settleRecursiveOrderProfits } from '../agent/settlement.service';
import { rollbackBundleOrderClaimsRepo } from '../commerce/commerce.repo';
import {
  checkOrderAvailabilityWithBundle,
  executeBundleFulfillment,
  fulfillSelectedCardAtomically,
} from '../commerce/commerce-checkout.helper';
import { executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import {
  postBalanceOrderStock,
  rollbackLocalOrderStockCheckpointRepo,
} from '../orders/orders.balance-recovery.repo';
import { dispatchBusinessWebhookEvent } from '../webhooks/webhooks.service';
import {
  findClaimedCardsByOrderNoRepo,
  findExistingUpstreamOrderForLocalNoRepo,
} from './payment.fulfill.repo';
import { tryResumeExistingFulfillment } from './payment.fulfill-resume';
import {
  findIntentPayloadJsonByNoRepo,
  findOrderByNo,
  findProductById,
  lockAwaitingAgentFundingCasRepo,
  markTenantOrderFulfillFailedRepo,
  markTenantOrderFulfillResultRepo,
  revertAwaitingAgentFundingCasRepo,
  updateOrderFulfillmentResult,
} from './payment.order.repo';
import { findPaymentIntentByNo, type PaymentFulfillLease } from './payment.repo';
import {
  clearRefundedDirectCollectFloorEventsRepo,
  refundDirectCollectFloorAtomicRepo,
} from './payment-posting.repo';

export * from './tenant-payment.plugins.service';

/**
 * 分站自有收款售出平台代销商品（两阶段分离第一阶段）：
 * 仅原子从分站站长钱包扣除拿货底价（严防负余额、防重扣幂等），不提前派发上级极差；
 * 上级极差在确认发卡/交付后再按 b2b_api 结算，若发生并发缺货则原子退还底价。
 */
export async function deductAgentDirectCollectFloorAtomic(
  env: Env,
  db: AppDatabase,
  params: {
    orderNo: string;
    sellingAgentId: number;
    baseMainTotal: number;
    totalAmount: number;
  }
): Promise<{ funded: boolean; floorAmount: number; sellerUserId: number }> {
  const seller = await getAgentLineageNode(env, params.sellingAgentId);
  if (seller?.status !== 'active') {
    return { funded: false, floorAmount: params.baseMainTotal, sellerUserId: seller?.user_id ?? 0 };
  }
  const floorAmount = roundCurrency(params.baseMainTotal * Number(seller.discount_rate));
  if (floorAmount <= 0) return { funded: true, floorAmount: 0, sellerUserId: seller.user_id };

  const debitKey = walletEventKey('direct-collect-floor', params.orderNo);
  const refundKey = walletEventKey('direct-collect-floor-refund', params.orderNo);
  const [existingDebit, existingRefund] = await Promise.all([
    readWalletEvent(db, debitKey),
    readWalletEvent(db, refundKey),
  ]);
  if (existingDebit && existingRefund) {
    // 若历史尝试因并发缺货或瞬时异常已退还底价，必须在 processing 独占锁内清理已借已还旧事件对后再重新实扣
    await clearRefundedDirectCollectFloorEventsRepo(db, params.orderNo);
    const stillHasRefund = await readWalletEvent(db, refundKey);
    if (stillHasRefund) {
      return { funded: false, floorAmount, sellerUserId: seller.user_id };
    }
  }

  const debit = await commitWalletEvent(
    db,
    {
      eventKey: debitKey,
      amount: floorAmount,
      when: accountCanPost(db, seller.user_id, -floorAmount),
    },
    (owned) =>
      walletPosting(db, owned, {
        userId: seller.user_id,
        type: 'order_pay',
        amount: -floorAmount,
        refNo: params.orderNo,
        note: `分站自有收款代销拿货底价扣款（${params.orderNo}）`,
      })
  );

  if (!debit.applied && debit.amount === null) {
    return { funded: false, floorAmount, sellerUserId: seller.user_id };
  }

  return { funded: true, floorAmount, sellerUserId: seller.user_id };
}

/** 结算分站直收平台代销商品的上级极差（两阶段分离第二阶段：仅在确认已交付/待人工发货时按实扣底价派发） */
export async function settleDirectCollectUpstreamProfits(
  env: Env,
  params: {
    orderNo: string;
    sellingAgentId: number;
    baseMainTotal: number;
    floorAmount: number;
    unitMainPrice?: number;
    quantity?: number;
  }
): Promise<number> {
  if (params.floorAmount <= 0) return 0;
  const settled = await settleRecursiveOrderProfits({
    env,
    orderNo: params.orderNo,
    sellingAgentId: params.sellingAgentId,
    baseMainTotal: params.baseMainTotal,
    totalAmount: params.floorAmount,
    mode: 'b2b_api',
    ...(params.unitMainPrice !== undefined ? { unitMainPrice: params.unitMainPrice } : {}),
    ...(params.quantity !== undefined ? { quantity: params.quantity } : {}),
  });
  return settled.totalSettledToChain;
}

/** 异步回调履约前检查：分站直收平台商品时原子扣拿货底价，不足则挂起 awaiting_agent_funding */
export async function ensureDirectCollectFloorFunded(
  env: Env,
  db: AppDatabase,
  params: {
    orderNo: string;
    sellingAgentId: number;
    baseMainTotal: number;
    totalAmount: number;
    lease: PaymentFulfillLease;
    renewLease: () => Promise<void>;
  }
): Promise<boolean> {
  const funding = await deductAgentDirectCollectFloorAtomic(env, db, params);
  if (funding.funded) return true;
  await params.renewLease();
  await updateOrderFulfillmentResult(
    db,
    params.orderNo,
    {
      status: 'awaiting_agent_funding',
      deliveredPayload: '',
      commissionAmount: 0,
      fulfillmentSource: 'local',
      upstreamSourceId: null,
      upstreamOrderNo: '',
      upstreamCostTotal: 0,
      upstreamStatus: 'none',
      upstreamError: `分站站长平台余额不足以支付拿货底价 ¥${funding.floorAmount.toFixed(2)}，等待充值补扣发卡`,
    },
    params.lease
  );
  void dispatchOpsNotification(env, 'upstream_alert', '分站直收订单因站长余额不足暂停履约', [
    `订单号：${params.orderNo} · 分站 #${params.sellingAgentId}`,
    `需扣拿货底价：¥${funding.floorAmount.toFixed(2)}`,
  ]);
  return false;
}

/** 分站站长充值余额后，针对 awaiting_agent_funding 订单一键补扣底价并自动发卡交付 */
export async function retryAgentOrderFunding(
  env: Env,
  ctx: ActiveAgentContext,
  orderNo: string,
  originUrl: string
) {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order || order.agentId !== ctx.agent.id) {
    throw Errors.notFound('未找到该分站订单');
  }
  if (order.settlementMode !== 'tenant_direct_collect' || Number(order.productOwnerAgentId || 0) !== 0) {
    throw Errors.forbidden('仅平台代销的分站自有直收待补款订单支持补扣拿货底价');
  }
  // 支持对上次补扣发卡中途崩溃滞留 processing（且异步收银台早已 fulfill_status='done' 释放租约）的直收单幂等断点恢复
  let recoveringStuckRetry = false;
  if (order.status === 'processing') {
    const linkedIntent = order.paymentIntentNo
      ? await findPaymentIntentByNo(db, order.paymentIntentNo)
      : null;
    const floorDebit = await readWalletEvent(db, walletEventKey('direct-collect-floor', order.orderNo));
    const floorRefund = await readWalletEvent(
      db,
      walletEventKey('direct-collect-floor-refund', order.orderNo)
    );
    if ((!linkedIntent || linkedIntent.fulfill_status === 'done') && floorDebit && !floorRefund) {
      recoveringStuckRetry = true;
    }
  }
  if (order.status !== 'awaiting_agent_funding' && !recoveringStuckRetry) {
    throw Errors.conflict(`该订单当前状态为 ${order.status}，无需补扣底价`);
  }
  const product = await findProductById(db, order.productId);
  if (product?.ownerAgentId !== 0) throw Errors.notFound('关联平台代销商品不存在');

  const specs = safeJsonParse<Array<{ id: string; name: string; price: number }>>(
    product.specsJson || '[]',
    []
  );
  const selectedSpec = specs.find((s) => s.id === (order.specId || 'default')) ??
    specs[0] ?? { id: order.specId || 'default', name: order.specName || '标准版', price: product.basePrice };
  const qty = Math.max(1, Number(order.quantity || 1));

  // 使用下单时固化的主站单价快照，防止主站后续改价导致站长补扣底价漂移
  const intentPayloadJson = order.paymentIntentNo
    ? await findIntentPayloadJsonByNoRepo(db, order.paymentIntentNo)
    : null;
  const intentPayload = safeJsonParse<{
    fulfillment?: { mainUnitPrice?: number; selectedCardId?: number; upstreamOnly?: boolean };
  }>(intentPayloadJson || '{}', {});
  const snapUnit = intentPayload.fulfillment?.mainUnitPrice;
  const selectedCardId = intentPayload.fulfillment?.selectedCardId;
  const upstreamOnly = Boolean(intentPayload.fulfillment?.upstreamOnly);
  const mainUnitPrice = typeof snapUnit === 'number' && snapUnit > 0 ? snapUnit : selectedSpec.price;
  const baseMainTotal = roundCurrency(mainUnitPrice * qty);

  // 先 CAS 锁定 awaiting_agent_funding → processing 防并发双扣与双发（崩溃恢复态已在 processing）
  if (!recoveringStuckRetry && !(await lockAwaitingAgentFundingCasRepo(db, order.orderNo))) {
    throw Errors.conflict('该订单正在补发处理中，请稍候刷新');
  }

  let funding: Awaited<ReturnType<typeof deductAgentDirectCollectFloorAtomic>> = {
    funded: false,
    floorAmount: 0,
    sellerUserId: 0,
  };
  let handledOutOfStock = false;
  let fulfill: Awaited<ReturnType<typeof executeUnifiedFulfillment>>;

  try {
    funding = await deductAgentDirectCollectFloorAtomic(env, db, {
      orderNo: order.orderNo,
      sellingAgentId: ctx.agent.id,
      baseMainTotal,
      totalAmount: order.totalAmount,
    });
    if (!funding.funded) {
      await revertAwaitingAgentFundingCasRepo(db, order.orderNo);
      handledOutOfStock = true;
      throw Errors.insufficientBalance(
        `您的平台钱包余额仍不足以支付拿货底价 ¥${funding.floorAmount.toFixed(2)}，请先充值后再试`
      );
    }

    const postLocalStock = (mode: 'cards' | 'seats' | 'manual') =>
      postBalanceOrderStock(db, order.orderNo, {
        productId: product.id,
        quantity: qty,
        mode,
      });

    const priorClaimedCards = recoveringStuckRetry
      ? await findClaimedCardsByOrderNoRepo(db, order.orderNo)
      : [];
    const resumed = recoveringStuckRetry
      ? await tryResumeExistingFulfillment(env, db, order.orderNo, qty, priorClaimedCards, {
          product,
          specId: selectedSpec.id,
          contactEmail: order.contactEmail,
          channel: 'web',
          selectedCardId,
        })
      : null;

    if (resumed) {
      fulfill = resumed;
    } else {
      const bundleItems = normalizeBundleItems(product.bundleItemsJson);
      const availability = await checkOrderAvailabilityWithBundle(env, db, {
        product,
        selectedSpec,
        specsCount: specs.length,
        qty,
        bundleItems,
      });
      if (upstreamOnly && !availability.hasHealthyUpstream) {
        if (funding.floorAmount > 0 && funding.sellerUserId > 0) {
          await refundDirectCollectFloorAtomicRepo(db, {
            orderNo: order.orderNo,
            sellingUserId: funding.sellerUserId,
          });
        }
        await markTenantOrderFulfillFailedRepo(db, order.orderNo, '该规格仅支持上游履约，当前没有可用货源。');
        handledOutOfStock = true;
        throw Errors.conflict('该规格仅支持上游履约，当前没有可用货源。');
      }
      if (upstreamOnly) availability.forceUpstreamOnly = true;

      fulfill = selectedCardId
        ? await fulfillSelectedCardAtomically(env, db, {
            orderNo: order.orderNo,
            productId: product.id,
            productOwnerAgentId: product.ownerAgentId,
            specId: selectedSpec.id,
            selectedCardId,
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
              paymentMethod: order.paymentMethod || 'epay',
              productId: product.id,
              productOwnerAgentId: product.ownerAgentId,
              productTitle: order.productTitle,
              spec: selectedSpec,
              specsCount: specs.length,
              quantity: qty,
              stockMode: product.stockMode || 'cards',
              deliveryType: product.deliveryType || 'auto',
              contactEmail: order.contactEmail,
              totalAmount: order.totalAmount,
              originUrl,
              customInputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
              availability,
              priorCardClaims: priorClaimedCards,
              postLocalStock,
            });
    }

    if (!fulfill.ok) {
      await rollbackBundleOrderClaimsRepo(db, order.orderNo).catch(() => false);
      await rollbackLocalOrderStockCheckpointRepo(db, {
        orderNo: order.orderNo,
        productId: product.id,
        quantity: qty,
      }).catch(() => undefined);
      if (funding.floorAmount > 0 && funding.sellerUserId > 0) {
        await refundDirectCollectFloorAtomicRepo(db, {
          orderNo: order.orderNo,
          sellingUserId: funding.sellerUserId,
        });
      }
      await markTenantOrderFulfillFailedRepo(db, order.orderNo, fulfill.conflictError || '补发时库存不足');
      handledOutOfStock = true;
      throw Errors.conflict(fulfill.conflictError || '补发时库存不足，已自动退还拿货底价');
    }
  } catch (err) {
    if (!handledOutOfStock) {
      const upAttempt = await findExistingUpstreamOrderForLocalNoRepo(db, order.orderNo).catch(() => null);
      if (!upAttempt) {
        await rollbackBundleOrderClaimsRepo(db, order.orderNo).catch(() => false);
        await rollbackLocalOrderStockCheckpointRepo(db, {
          orderNo: order.orderNo,
          productId: product.id,
          quantity: qty,
        }).catch(() => undefined);
        if (funding.funded && funding.floorAmount > 0 && funding.sellerUserId > 0) {
          await refundDirectCollectFloorAtomicRepo(db, {
            orderNo: order.orderNo,
            sellingUserId: funding.sellerUserId,
          }).catch(() => undefined);
        }
        await revertAwaitingAgentFundingCasRepo(db, order.orderNo).catch(() => undefined);
      } else if (
        upAttempt &&
        ['pending', 'timeout_unknown', 'orphan', 'succeeded'].includes(upAttempt.status)
      ) {
        await markTenantOrderFulfillResultRepo(db, order.orderNo, {
          status: 'upstream_pending',
          commissionAmount: 0,
          deliveredPayload: '',
          fulfillmentSource: 'upstream',
          upstreamSourceId: upAttempt.sourceId,
          upstreamOrderNo: upAttempt.upstreamOrderNo || '',
          upstreamCostTotal: Number(upAttempt.upstreamCost || 0),
          upstreamStatus: 'pending',
          upstreamError: err instanceof Error ? err.message : '上游采购状态待轮询确认',
        }).catch(() => undefined);
      }
    }
    if (err instanceof AppError) throw err;
    throw err;
  }

  let commissionAmount = 0;
  if (
    (fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') &&
    product.ownerAgentId === 0 &&
    funding.floorAmount > 0
  ) {
    commissionAmount = await settleDirectCollectUpstreamProfits(env, {
      orderNo: order.orderNo,
      sellingAgentId: ctx.agent.id,
      baseMainTotal,
      floorAmount: funding.floorAmount,
      unitMainPrice: mainUnitPrice,
      quantity: qty,
    });
  }

  await markTenantOrderFulfillResultRepo(db, order.orderNo, {
    status: fulfill.orderStatus,
    commissionAmount,
    deliveredPayload: await sealDeliveryPayload(env, order.orderNo, fulfill.deliveredLines.join('\n')),
    fulfillmentSource: fulfill.fulfillmentSource,
    upstreamSourceId: fulfill.upstreamSourceId,
    upstreamOrderNo: fulfill.upstreamOrderNo,
    upstreamCostTotal: fulfill.upstreamCostTotal,
    upstreamStatus: fulfill.upstreamStatus,
    upstreamError: fulfill.upstreamError,
  });

  if (fulfill.orderStatus === 'delivered' || fulfill.orderStatus === 'paid') {
    await dispatchBusinessWebhookEvent(
      env,
      fulfill.orderStatus === 'delivered' ? 'order.delivered' : 'order.created',
      {
        order_no: order.orderNo,
        public_order_no: order.publicOrderNo || order.orderNo,
        product_id: order.productId,
        product_title: order.productTitle,
        spec_id: selectedSpec.id,
        quantity: qty,
        total_amount: order.totalAmount,
        contact_email: order.contactEmail,
        status: fulfill.orderStatus,
        custom_inputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
      }
    ).catch(() => undefined);
    if (order.publicOrderNo) {
      await sendQueuedOrderEmails(env, order.agentId ?? 0, order.publicOrderNo).catch(() => undefined);
    }
  }

  void dispatchOpsNotification(env, 'new_order', '分站待补款订单已完成补扣发卡', [
    `订单号：${order.orderNo}`,
    `分站：@${ctx.agent.slug}`,
    `扣除拿货底价：¥${funding.floorAmount.toFixed(2)}`,
    `状态：${fulfill.orderStatus}`,
  ]);

  bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: ctx.agent.id });
  return { ok: true, status: fulfill.orderStatus };
}
