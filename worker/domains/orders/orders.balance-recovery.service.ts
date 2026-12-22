import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import { roundCurrency } from '@shared/domain/money';
import { canBuyAtAgentPrice } from '@shared/domain/pricing';
import type { OrderRow } from '../../db/schema/index';
import type { ProductSpec } from '../../db/types';
import type { Env } from '../../env';
import {
  INVENTORY_CREDENTIAL_SCOPE,
  readDeliveryPayload,
  readStoredCredential,
  sealDeliveryPayload,
} from '../../infra/credential-storage';
import { type AppDatabase, createDb } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { logger } from '../../infra/logger';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { settleRecursiveOrderProfits } from '../agent/settlement.service';
import {
  listAvailableLoopCardsForSpecRepo,
  readBundleOrderClaimsRepo,
  rollbackBundleOrderClaimsRepo,
} from '../commerce/commerce.repo';
import { fulfillCompletedGroupBuySession } from '../commerce/group-buy.fulfill.service';
import {
  findGroupBuyMemberByOrderNoRepo,
  findGroupBuySessionByIdRepo,
  findGroupBuySessionPriceByIdRepo,
  markGroupBuyCompletedCasRepo,
  markOrderGroupingRepo,
  refundGroupBuyMemberAtomicallyRepo,
} from '../commerce/group-buy.repo';
import { buildLocalOrderDelivery } from '../fulfillment/fulfillment.service';
import { findClaimedCardsByOrderNoRepo } from '../payment/payment.fulfill.repo';
import { findProductById } from '../payment/payment.order.repo';
import { findBlockingUpstreamAttemptRepo } from '../upstream/upstream.orders.repo';
import { pollSingleUpstreamOrder } from '../upstream/upstream.poll.service';
import {
  expiredBalanceOrderGuard,
  listExpiredBalanceOrders,
  postBalanceOrderStock,
  readBalanceOrderStock,
} from './orders.balance-recovery.repo';
import { finalizeProcessingOrderCas, findActiveAgentByUserIdForOrder } from './orders.repo';
import { requestImmediateOrderAbort } from './orders.wallet.repo';

async function recoverBalanceOrder(env: Env, db: AppDatabase, order: OrderRow) {
  const { orderNo, quantity, productId, contactEmail } = order;
  const guard = expiredBalanceOrderGuard(db, orderNo);
  const gbMember = await findGroupBuyMemberByOrderNoRepo(db, orderNo);
  if (gbMember) {
    const gbSession = await findGroupBuySessionByIdRepo(db, gbMember.sessionId);
    if (gbSession?.status === 'expired_refunded') {
      await refundGroupBuyMemberAtomicallyRepo(db, {
        orderNo,
        userId: gbMember.userId,
        cashAmount: gbMember.paidAmount,
        promoAmount: gbMember.promoUsedAmount,
        memberId: gbMember.id,
        couponRollback: { kind: 'auto' },
        guard,
        note: `拼团 ${gbSession.code} 超时未成团，余额订单恢复自动退款`,
      });
    } else if (
      gbSession &&
      (gbSession.status === 'completed' || gbSession.currentSize >= gbSession.requiredSize)
    ) {
      const completedSession =
        gbSession.status === 'open'
          ? await markGroupBuyCompletedCasRepo(db, gbSession.id, new Date().toISOString())
          : gbSession;
      if (completedSession) {
        // 严禁将已认领卡密或进入成团发卡的 processing 订单回退为 grouping，直接以断点恢复模式续跑防双扣卡密
        await fulfillCompletedGroupBuySession(env, db, completedSession, '', {
          allowProcessingRecovery: true,
        });
      }
    } else {
      await markOrderGroupingRepo(db, orderNo, gbMember.sessionId);
    }
    return;
  }

  const upstream = await findBlockingUpstreamAttemptRepo(db, orderNo);
  if (upstream) {
    const result = await finalizeProcessingOrderCas(
      db,
      orderNo,
      {
        status: 'upstream_pending',
        fulfillmentSource: 'upstream',
        upstreamSourceId: upstream.sourceId,
        upstreamOrderNo: upstream.upstreamOrderNo,
        upstreamCostTotal: upstream.upstreamCost,
        upstreamStatus: 'pending',
        upstreamError: upstream.errorMessage,
      },
      { guard, clearStock: true }
    );
    // 继续核对原采购号，避免再采购或在状态不明时退款。
    if (result.updated && upstream.status === 'succeeded') await pollSingleUpstreamOrder(env, upstream.id);
    return;
  }

  const [checkpoint, cards, product, bundleSnap] = await Promise.all([
    readBalanceOrderStock(db, orderNo),
    findClaimedCardsByOrderNoRepo(db, orderNo),
    findProductById(db, productId),
    readBundleOrderClaimsRepo(db, orderNo),
  ]);
  const isBundle = normalizeBundleItems(product?.bundleItemsJson).length > 0;
  const channel = order.channel === 'reseller_api' ? 'reseller_api' : 'web';
  const delivery = { orderNo, quantity, productId, contactEmail, channel } as const;
  let lines: string[];
  if (bundleSnap?.done && bundleSnap.sealedPayload) {
    const plain = await readDeliveryPayload(env, orderNo, bundleSnap.sealedPayload);
    if (!plain) {
      await rollbackBundleOrderClaimsRepo(db, orderNo, guard);
      await requestImmediateOrderAbort(db, orderNo, undefined, guard);
      return;
    }
    lines = plain.split('\n');
  } else if (isBundle || bundleSnap) {
    await rollbackBundleOrderClaimsRepo(db, orderNo, guard);
    await requestImmediateOrderAbort(db, orderNo, undefined, guard);
    return;
  } else if (checkpoint && checkpoint.mode !== 'cards') {
    lines = buildLocalOrderDelivery(delivery, checkpoint.mode, checkpoint.endSeat);
  } else if (cards.length === quantity) {
    lines = await Promise.all(
      cards.map((card) => readStoredCredential(env, card.cardContent, INVENTORY_CREDENTIAL_SCOPE))
    );
    if (
      !checkpoint &&
      product &&
      (await postBalanceOrderStock(db, orderNo, {
        productId,
        quantity,
        mode: 'cards',
        guard,
      })) === null
    )
      return;
  } else if (checkpoint?.mode === 'cards' && product) {
    // 恢复已写卡密断点但无 sold 卡密记录的订单（典型场景：普通或预选循环卡密）
    const loopCards = await listAvailableLoopCardsForSpecRepo(db, {
      productId,
      productOwnerAgentId: product.ownerAgentId,
      specId: order.specId || 'default',
    });
    if (loopCards.length > 0) {
      const startOffset = Math.max(0, Number(checkpoint.endSeat || quantity) - quantity);
      lines = [];
      for (let i = 0; i < quantity; i++) {
        const lc = loopCards[(startOffset + i) % loopCards.length];
        const cred = await readStoredCredential(env, lc.cardContent, INVENTORY_CREDENTIAL_SCOPE);
        lines.push(lc.publicLabel ? `[${lc.publicLabel}] ${cred}` : cred);
      }
    } else {
      await requestImmediateOrderAbort(db, orderNo, undefined, guard);
      return;
    }
  } else {
    if (!checkpoint) await requestImmediateOrderAbort(db, orderNo, undefined, guard);
    return;
  }

  let commissionAmount = 0;
  if (
    order.agentId &&
    product &&
    product.ownerAgentId === 0 &&
    order.settlementMode !== 'tenant_direct_collect'
  ) {
    const specs = safeJsonParse<ProductSpec[]>(product.specsJson, []);
    const spec = specs.find((item) => item.id === order.specId);
    const groupBuyPrice = order.groupBuySessionId
      ? await findGroupBuySessionPriceByIdRepo(db, order.groupBuySessionId)
      : null;
    const unitMainPrice =
      groupBuyPrice !== null && groupBuyPrice > 0 ? groupBuyPrice : Number(spec?.price ?? product.basePrice);
    const buyerAgent =
      channel === 'web' && order.userId && !order.groupBuySessionId
        ? await findActiveAgentByUserIdForOrder(db, order.userId)
        : null;
    const wholesaleAgent = buyerAgent && canBuyAtAgentPrice(order.agentId, buyerAgent) ? buyerAgent : null;
    const posted = await settleRecursiveOrderProfits({
      env,
      orderNo,
      sellingAgentId: wholesaleAgent?.id ?? order.agentId,
      baseMainTotal: roundCurrency(unitMainPrice * quantity),
      totalAmount: order.totalAmount,
      mode: channel === 'reseller_api' || wholesaleAgent ? 'b2b_api' : 'retail',
      guard,
      unitMainPrice,
      quantity,
    });
    commissionAmount = posted.totalSettledToChain;
  }
  const result = await finalizeProcessingOrderCas(
    db,
    orderNo,
    {
      status: channel === 'web' && product?.deliveryType === 'manual' ? 'paid' : 'delivered',
      deliveredPayload: await sealDeliveryPayload(env, orderNo, lines.join('\n')),
      commissionAmount,
    },
    { guard, clearStock: true }
  );
  if (result.updated) await settleAffiliateRewardForOrder(env, orderNo);
}

/** 补偿超时的余额订单，先核实已有的采购和库存，再推进原订单。 */
export async function recoverExpiredBalanceOrders(env: Env): Promise<number> {
  const db = createDb(env.DB);
  const expired = await listExpiredBalanceOrders(db);
  let recovered = 0;
  for (const { order } of expired) {
    try {
      await recoverBalanceOrder(env, db, order);
      recovered += 1;
    } catch (err) {
      logger.warn('balance_order_recovery_retry', {
        orderNo: order.orderNo,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return recovered;
}
