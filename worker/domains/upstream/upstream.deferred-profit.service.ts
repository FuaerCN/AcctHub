import { roundCurrency } from '@shared/domain/money';
import { canBuyAtAgentPrice } from '@shared/domain/pricing';
import type { orders } from '../../db/schema/index';
import type { ProductSpec } from '../../db/types';
import type { Env } from '../../env';
import type { AppDatabase } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { readWalletEvent, walletEventKey } from '../account/wallet-event.repo';
import { settleOrderProfitDispatch } from '../agent/settlement.service';
import { findGroupBuySessionPriceByIdRepo } from '../commerce/group-buy.repo';
import { findActiveAgentByUserIdForOrder } from '../orders/orders.repo';
import { findIntentPayloadJsonByNoRepo } from '../payment/payment.order.repo';
import { settleDirectCollectUpstreamProfits } from '../payment/tenant-payment.service';
import { updateOrderCommissionAmountRepo } from './upstream.orders.repo';

/**
 * 统一补结算由异步上游（Webhook / Cron 查单 / 换源重试 / 人工补发）或外部履约回调
 * 完结订单时的延迟分润，消除多链路分润口径分叉与直收/拼团/主站批采双重派润风险。
 */
export async function settleDeferredDeliveredOrderProfits(
  env: Env,
  db: AppDatabase,
  input: {
    order: typeof orders.$inferSelect;
    prodSpecsJson: string | null;
  }
): Promise<void> {
  const { order, prodSpecsJson } = input;
  if (Number(order.commissionAmount || 0) !== 0 || Number(order.productOwnerAgentId || 0) !== 0) {
    return;
  }

  const qty = Math.max(1, Number(order.quantity || 1));
  const specs = safeJsonParse<ProductSpec[]>(prodSpecsJson || '[]', []);
  const matchedSpec = specs.find((s) => s.id === order.specId);
  const intentPayloadJson = order.paymentIntentNo
    ? await findIntentPayloadJsonByNoRepo(db, order.paymentIntentNo)
    : null;
  const intentPayload = safeJsonParse<{
    buyer_wholesale_agent_id?: number;
    fulfillment?: { mainUnitPrice?: number };
  }>(intentPayloadJson || '{}', {});

  const groupBuyPrice = order.groupBuySessionId
    ? await findGroupBuySessionPriceByIdRepo(db, order.groupBuySessionId)
    : null;
  const snapMainUnit = intentPayload.fulfillment?.mainUnitPrice;
  const mainUnitPrice =
    groupBuyPrice !== null && groupBuyPrice > 0
      ? groupBuyPrice
      : typeof snapMainUnit === 'number' && snapMainUnit > 0
        ? snapMainUnit
        : Number(matchedSpec?.price ?? order.unitPrice ?? 0);
  const baseMainTotal = roundCurrency(mainUnitPrice * qty);
  const totalAmount = Number(order.totalAmount || 0);

  if (order.settlementMode === 'tenant_direct_collect') {
    if (order.agentId && Number(order.agentId) > 0) {
      const floorDebit = await readWalletEvent(db, walletEventKey('direct-collect-floor', order.orderNo));
      const floorAmount = roundCurrency(Number(floorDebit?.amount ?? 0));
      if (floorAmount > 0) {
        const settledAmt = await settleDirectCollectUpstreamProfits(env, {
          orderNo: order.orderNo,
          sellingAgentId: Number(order.agentId),
          baseMainTotal,
          floorAmount,
          unitMainPrice: mainUnitPrice,
          quantity: qty,
        });
        if (settledAmt > 0) {
          await updateOrderCommissionAmountRepo(db, order.orderNo, settledAmt);
        }
      }
    }
    return;
  }

  const hasExplicitWholesaleSnap =
    !order.groupBuySessionId && typeof intentPayload.buyer_wholesale_agent_id === 'number';
  let buyerWholesaleAgentId = order.groupBuySessionId
    ? 0
    : Number(intentPayload.buyer_wholesale_agent_id || 0);

  if (order.channel === 'reseller_api' && order.agentId && !order.groupBuySessionId) {
    buyerWholesaleAgentId = Number(order.agentId);
  } else if (
    buyerWholesaleAgentId <= 0 &&
    !hasExplicitWholesaleSnap &&
    order.userId &&
    !order.groupBuySessionId
  ) {
    const buyerAgent = await findActiveAgentByUserIdForOrder(db, order.userId);
    const siteId = order.agentId ? Number(order.agentId) : 0;
    if (
      buyerAgent &&
      canBuyAtAgentPrice(siteId, buyerAgent) &&
      (siteId > 0 || order.unitPrice < mainUnitPrice)
    ) {
      buyerWholesaleAgentId = buyerAgent.id;
    }
  }

  const settledAmt = await settleOrderProfitDispatch({
    env,
    orderNo: order.orderNo,
    productOwnerAgentId: 0,
    buyerWholesaleAgentId,
    sellingAgentId: order.agentId ? Number(order.agentId) : 0,
    baseMainTotal,
    totalAmount,
    unitMainPrice: mainUnitPrice,
    quantity: qty,
  });
  if (settledAmt > 0) {
    await updateOrderCommissionAmountRepo(db, order.orderNo, settledAmt);
  }
}
