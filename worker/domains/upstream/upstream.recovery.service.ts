import type { Env } from '../../env';
import { containsBuiltInSampleCredential, readStoredCredential } from '../../infra/credential-storage';
import { generateBizNo } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { dispatchOpsNotification } from '../../infra/notify';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { processOrderRefund } from '../refund/refund.service';
import {
  hasCompleteUpstreamUnits,
  isSupplierProcurementEnabled,
  placeUpstreamOrder,
} from './upstream.order.adapter';
import {
  findBindingWithSourceByIdRepo,
  findConflictingUpstreamOrderNoRepo,
  findUpstreamOrderByIdRepo,
  insertUpstreamOrderRepo,
  updateUpstreamOrderRepo,
} from './upstream.orders.repo';
import { completeRestockPurchaseRepo } from './upstream.recovery.repo';

/** 预拉囤货模式：从上游批量采购卡密并直接入库本地 product_cards */
export async function pullUpstreamCardsToLocalStock(
  env: Env,
  params: { bindingId: number; quantity: number; originUrl: string }
): Promise<{ imported: number; upstreamOrderNo: string; cost: number; cards: string[]; status: string }> {
  const qty = Math.min(50, Math.max(1, Math.floor(params.quantity)));
  const db = createDb(env.DB);
  const found = await findBindingWithSourceByIdRepo(db, params.bindingId);
  if (!found) throw new Error('上游 SKU 路由绑定不存在');

  const { binding: b, source } = found;
  if (source.adapter_type === 'mock_sandbox') throw new Error('模拟货源不能预拉可售库存');
  if (!isSupplierProcurementEnabled(env, source)) throw new Error('该上游货源尚未启用新采购');
  if (source.status !== 'active') throw new Error('关联上游货源已停用，禁止预拉囤货采购');
  if (b.isEnabled !== 1) throw new Error('该上游 SKU 路由绑定已停用，禁止预拉囤货采购');
  if (b.circuitBrokenReason?.trim()) {
    throw new Error(`该上游 SKU 路由绑定已熔断（${b.circuitBrokenReason.trim()}），禁止预拉囤货采购`);
  }
  const batchRef = generateBizNo('PULL');
  const upOrderId = await insertUpstreamOrderRepo(db, {
    localOrderNo: '',
    attemptNo: 1,
    idempotencyOutTradeNo: batchRef,
    sourceId: source.id,
    sourceName: source.name,
    bindingId: b.id,
    productId: b.productId,
    specId: b.specId,
    upstreamItemId: b.upstreamItemId,
    upstreamSpecId: b.upstreamSpecId || '',
    quantity: qty,
    upstreamCost: Number((Number(b.cachedCost || 0) * qty).toFixed(2)),
    status: 'pending',
    purpose: 'restock_pull',
  });

  const res = await placeUpstreamOrder(env, source, {
    upstreamItemId: b.upstreamItemId,
    upstreamSpecId: b.upstreamSpecId || undefined,
    quantity: qty,
    outTradeNo: batchRef,
    webhookUrl: `${params.originUrl.replace(/\/$/, '')}/api/webhooks/upstream/${source.id}`,
    unitCostHint: Number(b.cachedCost || 0),
  });

  const mismatchOutTrade = Boolean(res.echoedOutTradeNo && res.echoedOutTradeNo !== batchRef);
  const conflictRow =
    !mismatchOutTrade && res.upstreamOrderNo
      ? await findConflictingUpstreamOrderNoRepo(db, source.id, res.upstreamOrderNo, upOrderId)
      : null;
  if (mismatchOutTrade || conflictRow) {
    const conflictMsg = mismatchOutTrade
      ? `预拉囤货上游返回商户单号（${res.echoedOutTradeNo}）与本次幂等批次号（${batchRef}）不一致，已转 orphan 禁止入库`
      : `预拉囤货上游返回单号（${res.upstreamOrderNo}）已被同源其他采购记录占用，已转 orphan 禁止入库`;
    await updateUpstreamOrderRepo(env, upOrderId, {
      status: 'orphan',
      upstreamCost: res.actualCost,
      ...(res.cards.length > 0 ? { cardsJson: JSON.stringify(res.cards) } : {}),
      errorMessage: conflictMsg,
      rawResponseJson: JSON.stringify(res.rawResponse),
    });
    void dispatchOpsNotification(env, 'upstream_alert', '【L4 预拉囤货单号冲突拦截】已封存至 orphan', [
      `货源：${source.name}`,
      `预拉单 #${upOrderId}（${mismatchOutTrade ? `错配商户单号 ${res.echoedOutTradeNo}` : `冲突上游单号 ${res.upstreamOrderNo}`}）`,
      conflictMsg,
    ]);
    throw new Error(conflictMsg);
  }

  if (res.status !== 'succeeded' || !hasCompleteUpstreamUnits(res.cards, qty)) {
    const updated = await updateUpstreamOrderRepo(env, upOrderId, {
      status: res.status === 'succeeded' ? 'pending' : res.status,
      upstreamOrderNo: res.upstreamOrderNo,
      errorMessage: res.errorMessage,
      rawResponseJson: JSON.stringify(res.rawResponse),
    });
    if (!updated) {
      const current = await findUpstreamOrderByIdRepo(db, upOrderId);
      if (current?.status === 'succeeded') {
        const stored = await readStoredCredential(
          env,
          current.cardsJson || '[]',
          `upstream-cards:${current.id}`
        ).catch(() => '[]');
        const savedCards = safeJsonParse<string[]>(stored, []);
        return {
          imported: savedCards.length,
          upstreamOrderNo: current.upstreamOrderNo,
          cost: Number(current.upstreamCost || 0),
          cards: savedCards,
          status: 'succeeded',
        };
      }
    }
    throw new Error(res.errorMessage || `预拉囤货未立即出卡（状态：${res.status}）`);
  }

  if (res.cards.some((c) => containsBuiltInSampleCredential(c))) {
    const sampleMsg = '预拉囤货真实上游渠道返回内置演示样例卡密，已拦截入库并封存至 orphan 记录';
    await updateUpstreamOrderRepo(env, upOrderId, {
      status: 'orphan',
      upstreamOrderNo: res.upstreamOrderNo,
      upstreamCost: res.actualCost,
      cardsJson: JSON.stringify(res.cards),
      errorMessage: sampleMsg,
      rawResponseJson: JSON.stringify(res.rawResponse),
    });
    void dispatchOpsNotification(env, 'upstream_alert', '【L4 预拉囤货样例凭证拦截】已封存至 orphan', [
      `货源：${source.name}`,
      `预拉单 #${upOrderId}（${res.upstreamOrderNo || batchRef}）`,
      sampleMsg,
    ]);
    throw new Error(sampleMsg);
  }

  const completed = await completeRestockPurchaseRepo(env, {
    purchaseId: upOrderId,
    productId: b.productId,
    specId: b.specId,
    cards: res.cards,
    upstreamOrderNo: res.upstreamOrderNo,
    actualCost: res.actualCost,
    rawResponseJson: JSON.stringify(res.rawResponse),
  });
  if (completed.status === 'orphan') throw new Error(completed.note || '采购单已停止入库，请检查采购台账');
  if (completed.imported > 0) {
    bumpEdgeCacheVersion({ scope: 'catalog' });
  }

  return {
    imported: completed.imported,
    upstreamOrderNo: res.upstreamOrderNo,
    cost: res.actualCost,
    cards: res.cards,
    status: 'succeeded',
  };
}

export { procureAfterSaleReplacementForTicket } from './upstream.replacement.service';

/** 异常单钱包动作与标准退款共用同一事件。 */
export async function refundFailedOrderToUserBalance(
  env: Env,
  orderNo: string,
  walletCompensation = false
): Promise<{ refundedToWallet: boolean; amount: number }> {
  const result = await processOrderRefund(
    env,
    orderNo,
    { route: walletCompensation ? 'wallet_compensation' : 'wallet' },
    true
  );
  return { refundedToWallet: result.refund.amountCny > 0, amount: result.refund.amountCny };
}
