import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import { roundCurrency } from '@shared/domain/money';
import type { GroupBuySessionRow } from '../../db/schema/index';
import type { ProductSpec } from '../../db/types';
import type { Env } from '../../env';
import { sealDeliveryPayload } from '../../infra/credential-storage';
import { type AppDatabase, createDb } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { drainMailOutbox, enqueueMail, resendQueuedOrderEmail } from '../../infra/mail.outbox';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { settleOrderProfitDispatch } from '../agent/settlement.service';
import { checkSpecAvailability, executeUnifiedFulfillment } from '../fulfillment/fulfillment.service';
import {
  postBalanceOrderStock,
  rollbackLocalOrderStockCheckpointRepo,
} from '../orders/orders.balance-recovery.repo';
import {
  findClaimedCardsByOrderNoRepo,
  findExistingUpstreamOrderForLocalNoRepo,
} from '../payment/payment.fulfill.repo';
import { tryResumeExistingFulfillment } from '../payment/payment.fulfill-resume';
import { findOrderByNo, findProductById, resolveSiteBrandName } from '../payment/payment.order.repo';
import { dispatchBusinessWebhookEvent } from '../webhooks/webhooks.service';
import { fulfillBundleCardsAtomically } from './bundle.service';
import { rollbackBundleOrderClaimsRepo } from './commerce.repo';
import { checkOrderAvailabilityWithBundle } from './commerce-checkout.helper';
import {
  claimGroupBuyMemberOrderFulfillCasRepo,
  findProductTitleByIdRepo,
  listExpiredOpenGroupBuysRepo,
  listGroupBuyMembersRepo,
  listIncompleteCompletedGroupBuysRepo,
  lockExpiredGroupBuyCasRepo,
  markGroupBuyCompletedCasRepo,
  markOrderGroupingRepo,
  reconcileUnrefundableExpiredMemberRepo,
  refundGroupBuyMemberAtomicallyRepo,
  updateGroupBuyMemberStatusRepo,
  updateGroupBuyOrderCommissionRepo,
  updateGroupBuyOrderFulfilledRepo,
} from './group-buy.repo';

/**
 * 拼团满员后：按单团员级 CAS 履约锁逐一为已付款团员发卡并推进订单为 delivered。
 * - 实时成团触发仅抢占 grouping -> processing，并发重入落败方直接跳过防双扣卡密；
 * - 定时补偿巡检（allowProcessingRecovery: true）额外接管崩溃滞留 processing 的团员，并优先复用已认领卡密或在途上游单断点。
 */
export async function fulfillCompletedGroupBuySession(
  env: Env,
  db: AppDatabase,
  session: GroupBuySessionRow,
  originUrl: string,
  options?: { allowProcessingRecovery?: boolean }
): Promise<void> {
  const members = await listGroupBuyMembersRepo(db, session.id);
  const product = await findProductById(db, session.productId);
  if (!product) return;

  const bundleItems = normalizeBundleItems(product.bundleItemsJson);
  const specs = safeJsonParse<ProductSpec[]>(product.specsJson || '[]', []);
  const selectedSpec: ProductSpec = specs.find((s) => s.id === session.specId) ?? {
    id: session.specId,
    name: '拼团合租版',
    price: Number(session.groupPrice),
  };

  for (const m of members) {
    if (m.status !== 'paid') continue;
    const order = await findOrderByNo(db, m.orderNo);
    if (!order) continue;

    const previousOrderStatus = order.status;
    let recoveringFromProcessing = false;
    if (order.status === 'grouping') {
      const claimed = await claimGroupBuyMemberOrderFulfillCasRepo(db, order.orderNo, session.id);
      if (!claimed) continue;
    } else if (order.status === 'fulfillment_failed' && options?.allowProcessingRecovery) {
      if (order.settlementMode === 'tenant_direct_collect' || product.ownerAgentId > 0) continue;
      const preAvail = await checkOrderAvailabilityWithBundle(env, db, {
        product,
        selectedSpec,
        specsCount: specs.length,
        qty: order.quantity,
        bundleItems,
      });
      if (!preAvail.available) continue;
      const claimed = await claimGroupBuyMemberOrderFulfillCasRepo(db, order.orderNo, session.id, {
        allowFailedRetry: true,
      });
      if (!claimed) continue;
    } else if (order.status === 'processing' && options?.allowProcessingRecovery) {
      recoveringFromProcessing = true;
    } else if (
      order.status === 'delivered' ||
      order.status === 'paid' ||
      order.status === 'upstream_pending'
    ) {
      await updateGroupBuyMemberStatusRepo(db, m.id, 'fulfilled');
      continue;
    } else if (order.status === 'refunded') {
      await updateGroupBuyMemberStatusRepo(db, m.id, 'refunded');
      continue;
    } else {
      continue;
    }

    if (order.settlementMode === 'tenant_direct_collect' || product.ownerAgentId > 0) {
      await updateGroupBuyOrderFulfilledRepo(db, order.orderNo, {
        status: 'fulfillment_failed',
        upstreamError: '分站私有或直收渠道订单严禁拼团自动发卡',
      });
      continue;
    }

    let deliveredLines: string[] = [];
    let finalStatus: 'delivered' | 'paid' | 'upstream_pending' | 'fulfillment_failed' = 'delivered';
    let fulfillmentSource: 'local' | 'upstream' = 'local';
    let upstreamSourceId: number | null = null;
    let upstreamOrderNo = '';
    let upstreamCostTotal = 0;
    let upstreamStatus: 'none' | 'pending' | 'delivered' | 'failed' = 'none';
    let upstreamError = '';

    const postLocalStock = (mode: 'cards' | 'seats' | 'manual') =>
      postBalanceOrderStock(db, order.orderNo, {
        productId: product.id,
        quantity: order.quantity,
        mode,
      });

    try {
      const priorCardClaims = recoveringFromProcessing
        ? await findClaimedCardsByOrderNoRepo(db, order.orderNo)
        : [];
      const resumed = recoveringFromProcessing
        ? await tryResumeExistingFulfillment(env, db, order.orderNo, order.quantity, priorCardClaims, {
            product,
            specId: selectedSpec.id,
            contactEmail: order.contactEmail,
            channel: 'web',
          })
        : null;

      if (resumed) {
        if (resumed.ok) {
          if (resumed.fulfillmentSource === 'local' && priorCardClaims.length > 0) {
            await postLocalStock('cards');
          }
          deliveredLines = resumed.deliveredLines;
          finalStatus = resumed.orderStatus;
          fulfillmentSource = resumed.fulfillmentSource;
          upstreamSourceId = resumed.upstreamSourceId;
          upstreamOrderNo = resumed.upstreamOrderNo;
          upstreamCostTotal = resumed.upstreamCostTotal;
          upstreamStatus = resumed.upstreamStatus;
          upstreamError = resumed.upstreamError;
        } else {
          const upAttempt = await findExistingUpstreamOrderForLocalNoRepo(db, order.orderNo).catch(
            () => null
          );
          if (!upAttempt) {
            await rollbackBundleOrderClaimsRepo(db, order.orderNo).catch(() => false);
            await rollbackLocalOrderStockCheckpointRepo(db, {
              orderNo: order.orderNo,
              productId: product.id,
              quantity: order.quantity,
            });
          }
          finalStatus = 'fulfillment_failed';
          upstreamError = resumed.conflictError || '拼团成团发卡恢复失败';
        }
      } else if (bundleItems.length > 0) {
        const bRes = await fulfillBundleCardsAtomically(env, db, {
          orderNo: order.orderNo,
          bundleProductId: product.id,
          bundleOwnerAgentId: product.ownerAgentId,
          bundleItems,
          quantity: order.quantity,
          contactEmail: order.contactEmail,
          originUrl,
          postLocalStock,
        });
        if (bRes.ok) {
          deliveredLines = bRes.deliveredLines;
        } else {
          await rollbackLocalOrderStockCheckpointRepo(db, {
            orderNo: order.orderNo,
            productId: product.id,
            quantity: order.quantity,
          });
          finalStatus = 'fulfillment_failed';
          upstreamError = bRes.error;
        }
      } else {
        const availability = await checkSpecAvailability(env, {
          productId: product.id,
          productOwnerAgentId: product.ownerAgentId,
          spec: selectedSpec,
          specsCount: specs.length,
          quantity: order.quantity,
          stockMode: product.stockMode || 'cards',
          deliveryType: product.deliveryType || 'auto',
          manualStock: product.manualStock || 0,
          seatTotal: product.seatTotal || 5,
          seatUsed: product.seatUsed || 0,
        });
        const fulfill = await executeUnifiedFulfillment(env, {
          orderNo: order.orderNo,
          channel: 'web',
          paymentMethod: order.paymentMethod,
          productId: product.id,
          productOwnerAgentId: product.ownerAgentId,
          productTitle: order.productTitle,
          spec: selectedSpec,
          specsCount: specs.length,
          quantity: order.quantity,
          stockMode: product.stockMode || 'cards',
          deliveryType: product.deliveryType || 'auto',
          contactEmail: order.contactEmail,
          totalAmount: order.totalAmount,
          originUrl,
          availability,
          priorCardClaims,
          postLocalStock,
        });
        if (fulfill.ok) {
          deliveredLines = fulfill.deliveredLines;
          finalStatus = fulfill.orderStatus;
          fulfillmentSource = fulfill.fulfillmentSource;
          upstreamSourceId = fulfill.upstreamSourceId;
          upstreamOrderNo = fulfill.upstreamOrderNo;
          upstreamCostTotal = fulfill.upstreamCostTotal;
          upstreamStatus = fulfill.upstreamStatus;
          upstreamError = fulfill.upstreamError;
        } else {
          await rollbackLocalOrderStockCheckpointRepo(db, {
            orderNo: order.orderNo,
            productId: product.id,
            quantity: order.quantity,
          });
          finalStatus = 'fulfillment_failed';
          upstreamError = fulfill.conflictError || '拼团成团发卡库存不足';
        }
      }
    } catch (err) {
      const upAttempt = await findExistingUpstreamOrderForLocalNoRepo(db, order.orderNo).catch(() => null);
      if (!upAttempt) {
        await rollbackBundleOrderClaimsRepo(db, order.orderNo).catch(() => false);
        await rollbackLocalOrderStockCheckpointRepo(db, {
          orderNo: order.orderNo,
          productId: product.id,
          quantity: order.quantity,
        }).catch(() => undefined);
        if (previousOrderStatus === 'fulfillment_failed') {
          await updateGroupBuyOrderFulfilledRepo(db, order.orderNo, {
            status: 'fulfillment_failed',
            upstreamError: order.upstreamError || '拼团补发瞬时异常，等待重试',
          }).catch(() => undefined);
        } else {
          await markOrderGroupingRepo(db, order.orderNo, session.id).catch(() => undefined);
        }
      }
      console.error('[group-buy] 团员履约异常，等待下一轮补偿恢复', { orderNo: order.orderNo, err });
      continue;
    }

    const existingCommissionAmount = Number(order.commissionAmount || 0);
    const nowIso = new Date().toISOString();
    let finalized = false;
    try {
      const sealed =
        deliveredLines.length > 0
          ? await sealDeliveryPayload(env, order.orderNo, deliveredLines.join('\n'))
          : '';
      finalized = await updateGroupBuyOrderFulfilledRepo(db, order.orderNo, {
        status: finalStatus,
        deliveredPayload: sealed,
        deliveredAt: finalStatus === 'delivered' ? nowIso : order.deliveredAt,
        commissionAmount: existingCommissionAmount,
        fulfillmentSource,
        upstreamSourceId,
        upstreamOrderNo,
        upstreamCostTotal,
        upstreamStatus,
        upstreamError,
      });
    } catch (err) {
      console.error('[group-buy] 团员终态落库瞬时异常，保留断点等待补偿恢复', {
        orderNo: order.orderNo,
        err,
      });
      continue;
    }
    if (!finalized) {
      const latestAfterCas = await findOrderByNo(db, order.orderNo).catch(() => null);
      if (latestAfterCas?.status === 'refunded' || latestAfterCas?.status === 'processing') {
        const upAttempt = await findExistingUpstreamOrderForLocalNoRepo(db, order.orderNo).catch(() => null);
        if (!upAttempt) {
          await rollbackBundleOrderClaimsRepo(db, order.orderNo).catch(() => false);
          await rollbackLocalOrderStockCheckpointRepo(db, {
            orderNo: order.orderNo,
            productId: product.id,
            quantity: order.quantity,
            allowRefunded: true,
          }).catch(() => undefined);
        }
        if (latestAfterCas.status === 'refunded') {
          await updateGroupBuyMemberStatusRepo(db, m.id, 'refunded').catch(() => undefined);
        }
      } else if (
        latestAfterCas?.status === 'delivered' ||
        latestAfterCas?.status === 'paid' ||
        latestAfterCas?.status === 'upstream_pending'
      ) {
        await updateGroupBuyMemberStatusRepo(db, m.id, 'fulfilled').catch(() => undefined);
      }
      continue;
    }

    if (
      existingCommissionAmount === 0 &&
      order.settlementMode !== 'tenant_direct_collect' &&
      (finalStatus === 'delivered' || finalStatus === 'paid')
    ) {
      try {
        const settledCommission = await settleOrderProfitDispatch({
          env,
          orderNo: order.orderNo,
          productOwnerAgentId: product.ownerAgentId,
          buyerWholesaleAgentId: 0,
          sellingAgentId: Number(order.agentId || 0),
          baseMainTotal: roundCurrency(Number(session.groupPrice) * order.quantity),
          totalAmount: order.totalAmount,
          unitMainPrice: Number(session.groupPrice),
          quantity: order.quantity,
        });
        if (settledCommission > 0) {
          await updateGroupBuyOrderCommissionRepo(db, order.orderNo, settledCommission);
        }
      } catch (err) {
        console.error('[group-buy] 同步成团分润结算失败', { orderNo: order.orderNo, err });
      }
    }

    if (finalStatus !== 'fulfillment_failed') {
      await updateGroupBuyMemberStatusRepo(db, m.id, 'fulfilled');
    }
    if (finalStatus === 'delivered' || finalStatus === 'paid') {
      bumpEdgeCacheVersion({ scope: 'catalog' });
      await settleAffiliateRewardForOrder(env, order.orderNo).catch(() => undefined);
      await dispatchBusinessWebhookEvent(
        env,
        finalStatus === 'delivered' ? 'order.delivered' : 'order.created',
        {
          order_no: order.orderNo,
          public_order_no: order.publicOrderNo || order.orderNo,
          product_id: order.productId,
          product_title: order.productTitle,
          spec_id: session.specId,
          quantity: order.quantity,
          total_amount: order.totalAmount,
          contact_email: order.contactEmail,
          status: finalStatus,
          custom_inputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
        }
      ).catch(() => undefined);
    }
    if (finalStatus === 'delivered') {
      await resendQueuedOrderEmail(
        env,
        order.id,
        Number(order.agentId || 0),
        order.publicOrderNo || order.orderNo
      ).catch(() => undefined);
    }
  }
}

/**
 * 定时巡检已满员待补发场次与超时未成团场次（支持 expired_refunded 中途异常恢复续退）：
 * CAS 锁定 expired_refunded -> 为全体已付款团员原子全额退回站内余额、推广金并回滚优惠券 -> 发送退款通知邮件
 */
export async function runScheduledGroupBuyMaintenance(env: Env): Promise<{
  expiredSessions: number;
  refundedMembers: number;
  recoveredSessions: number;
}> {
  const db = createDb(env.DB);
  const nowIso = new Date().toISOString();
  const incompleteCompleted = await listIncompleteCompletedGroupBuysRepo(db);
  for (const candidateSession of incompleteCompleted) {
    try {
      const completedSession =
        candidateSession.status === 'open'
          ? await markGroupBuyCompletedCasRepo(db, candidateSession.id, nowIso)
          : candidateSession;
      if (completedSession) {
        await fulfillCompletedGroupBuySession(env, db, completedSession, '', {
          allowProcessingRecovery: true,
        });
      }
    } catch (err) {
      console.error('[group-buy] 成团巡检补发场次异常，继续处理其余场次', {
        sessionId: candidateSession.id,
        err,
      });
    }
  }
  const expired = await listExpiredOpenGroupBuysRepo(db, nowIso);
  let expiredSessions = 0;
  let refundedMembers = 0;

  for (const session of expired) {
    try {
      if (session.status === 'open') {
        const locked = await lockExpiredGroupBuyCasRepo(db, session.id, nowIso);
        if (!locked) continue;
        expiredSessions += 1;
      }

      const members = await listGroupBuyMembersRepo(db, session.id);
      const [brandName, prodTitle] = await Promise.all([
        resolveSiteBrandName(db, session.siteAgentId).catch(() => 'AcctHub'),
        findProductTitleByIdRepo(db, session.productId),
      ]);

      for (const m of members) {
        if (m.status !== 'paid') continue;
        try {
          const note = `拼团 ${session.code} 超时未成团，自动全额退回站内余额`;
          const refundRes = await refundGroupBuyMemberAtomicallyRepo(db, {
            orderNo: m.orderNo,
            userId: m.userId,
            cashAmount: m.paidAmount,
            promoAmount: m.promoUsedAmount,
            memberId: m.id,
            couponRollback: { kind: 'auto' },
            note,
          });
          if (!refundRes.applied) {
            await reconcileUnrefundableExpiredMemberRepo(db, {
              memberId: m.id,
              orderNo: m.orderNo,
              userId: m.userId,
              reason: `${note}（关联会员账户异常，转人工核退）`,
            });
            continue;
          }
          refundedMembers += 1;

          const totalRefunded = roundCurrency(m.paidAmount + m.promoUsedAmount);
          if (m.email && !m.email.endsWith('@oauth.local')) {
            await enqueueMail(env, session.siteAgentId, `gb_refund:${m.orderNo}`, {
              to: m.email,
              subject: `【${brandName}】拼团 ${session.code} 超时未成团，¥${totalRefunded.toFixed(2)} 已自动原路退回账户`,
              text: `您好！您参与的「${prodTitle || '拼团商品'}」（团号：${session.code}，订单号：${m.orderNo}）在截止时间内未满 ${session.requiredSize} 人成团，系统已将实付金额 ¥${m.paidAmount.toFixed(2)} 与推广消费金 ¥${m.promoUsedAmount.toFixed(2)} 全额退回您的站内账户，可随时重新开团或购买其他商品。`,
              html: `<p>您好！您参与的 <strong>${prodTitle || '拼团商品'}</strong>（团号：<code>${session.code}</code>）超时未成团，实付款 <strong>¥${m.paidAmount.toFixed(2)}</strong> 与推广消费金 <strong>¥${m.promoUsedAmount.toFixed(2)}</strong> 已自动全额退回您的站内账户。</p>`,
              scene: 'group_buy_refund',
              orderNo: m.orderNo,
            }).catch(() => undefined);
          }
        } catch (err) {
          console.error('[group-buy] 超时拼团成员退款异常，继续处理其余成员', {
            sessionId: session.id,
            orderNo: m.orderNo,
            err,
          });
        }
      }
    } catch (err) {
      console.error('[group-buy] 超时拼团场次退款异常，继续处理其余场次', {
        sessionId: session.id,
        err,
      });
    }
  }

  if (expiredSessions > 0 || refundedMembers > 0) {
    bumpEdgeCacheVersion({ scope: 'catalog' });
  }
  if (refundedMembers > 0) {
    await drainMailOutbox(env).catch(() => undefined);
  }
  return { expiredSessions, refundedMembers, recoveredSessions: incompleteCompleted.length };
}
