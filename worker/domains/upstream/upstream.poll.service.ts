import type { upstreamOrders } from '../../db/schema/index';
import type { Env } from '../../env';
import { containsBuiltInSampleCredential, readStoredCredential } from '../../infra/credential-storage';
import { createDb } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { dispatchOpsNotification } from '../../infra/notify';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { finalizeOrderDeliveryWithCards } from './upstream.fulfillment.service';
import { hasCompleteUpstreamUnits } from './upstream.order.adapter';
import {
  bumpUpstreamOrderRetryRepo,
  findConflictingUpstreamOrderNoRepo,
  findOrderWithProductWarrantyRepo,
  findUpstreamOrderByIdRepo,
  markPendingOrderFailedRepo,
  markSucceededUpstreamOrderOrphanRepo,
  updateUpstreamOrderRepo,
} from './upstream.orders.repo';
import { listPendingUpstreamOrderIdsRepo } from './upstream.poll.repo';
import { queryUpstreamOrder } from './upstream.query.adapter';
import { completeRestockPurchaseRepo } from './upstream.recovery.repo';
import {
  detachFailedReplacementTicketLockRepo,
  failStaleLocalReplacementOrderRepo,
  parseRecordedLocalReplacementCardIds,
  releaseLocalReplacementCardsRepo,
} from './upstream.replacement.repo';
import {
  deliverReplacementPurchase,
  hasReplacementCardsForDeliveryOrQuarantine,
  sendReplacementMail,
} from './upstream.replacement-delivery.service';
import { findUpstreamSourceById } from './upstream.repo';

/**
 * 统一处理上游异步出卡后的三类落地归属：
 * 1. restock_pull：预拉囤货真正入库本地 product_cards
 * 2. after_sale_replace：使用持久化的原单与工单归属进行换新
 * 3. order_fulfill / manual_retry：交付原订单；若无法交付（如不存在/已退）标记 orphan 止损不堵队头
 */
export async function settleAsyncUpstreamCardsOutcome(
  env: Env,
  input: {
    upOrder: typeof upstreamOrders.$inferSelect;
    sourceId: number;
    cards: string[];
    upstreamOrderNo: string;
    actualCost: number;
    originUrl: string;
    rawResponseJson?: string;
  }
): Promise<{ status: 'succeeded' | 'orphan' | 'pending' }> {
  const { upOrder, sourceId, cards, upstreamOrderNo, actualCost, originUrl, rawResponseJson } = input;
  if (upOrder.status === 'succeeded' || upOrder.status === 'orphan') {
    return { status: upOrder.status };
  }

  const canSettleOrQuarantineReplacement =
    upOrder.purpose === 'after_sale_replace' &&
    hasReplacementCardsForDeliveryOrQuarantine(cards, upOrder.quantity, upOrder.sourceId);
  if (!hasCompleteUpstreamUnits(cards, upOrder.quantity) && !canSettleOrQuarantineReplacement) {
    return { status: 'pending' };
  }

  const db = createDb(env.DB);
  const resolvedUpNo = upstreamOrderNo || upOrder.upstreamOrderNo || '';
  const cardsJson = JSON.stringify(cards);
  const source = await findUpstreamSourceById(db, upOrder.sourceId);

  // 非仿真真实上游渠道若返回内置演示样例卡密，立即拦截封存为 orphan，严禁交付给真实买家
  if (
    source &&
    source.adapter_type !== 'mock_sandbox' &&
    cards.some((c) => containsBuiltInSampleCredential(c))
  ) {
    const sampleMsg = '真实上游渠道返回内置演示样例卡密，已拦截交付并封存至 orphan 记录';
    const quarantined = await updateUpstreamOrderRepo(env, upOrder.id, {
      status: 'orphan',
      upstreamOrderNo: resolvedUpNo,
      upstreamCost: actualCost,
      cardsJson,
      errorMessage: sampleMsg,
      ...(rawResponseJson ? { rawResponseJson } : {}),
    });
    if (!quarantined) {
      const current = await findUpstreamOrderByIdRepo(db, upOrder.id);
      if (current?.status === 'succeeded') return { status: 'succeeded' };
      return { status: current?.status === 'orphan' ? 'orphan' : 'pending' };
    }
    void dispatchOpsNotification(env, 'upstream_alert', '【L4 样例凭证拦截告警】真实上游返回演示卡密', [
      `上游采购单 #${upOrder.id}（${resolvedUpNo || upOrder.idempotencyOutTradeNo}）`,
      sampleMsg,
    ]);
    return { status: 'orphan' };
  }

  if (upOrder.purpose === 'restock_pull') {
    const prodId = Number(upOrder.productId || 0);
    if (prodId <= 0) {
      const msg = '预拉囤货上游单缺少有效 product_id，已转为 orphan 待人工核查';
      await updateUpstreamOrderRepo(env, upOrder.id, {
        status: 'orphan',
        upstreamOrderNo: resolvedUpNo,
        upstreamCost: actualCost,
        cardsJson,
        errorMessage: msg,
        ...(rawResponseJson ? { rawResponseJson } : {}),
      });
      return { status: 'orphan' };
    }
    const restocked = await completeRestockPurchaseRepo(env, {
      purchaseId: upOrder.id,
      productId: prodId,
      specId: upOrder.specId || 'default',
      cards,
      upstreamOrderNo: resolvedUpNo,
      actualCost,
      rawResponseJson,
      simulated: !source || source.adapter_type === 'mock_sandbox',
    });
    if (restocked.status === 'succeeded' && restocked.imported > 0) {
      bumpEdgeCacheVersion({ scope: 'catalog' });
    }
    if (restocked.status === 'orphan' && restocked.note) {
      void dispatchOpsNotification(env, 'upstream_alert', '【L4 异步预拉囤货异常拦截】已封存至 orphan', [
        `上游采购单 #${upOrder.id}（${resolvedUpNo || upOrder.idempotencyOutTradeNo}）`,
        restocked.note,
      ]);
    }
    return { status: restocked.status };
  }

  if (upOrder.purpose === 'after_sale_replace') {
    const status = await deliverReplacementPurchase(env, upOrder, cards, resolvedUpNo, actualCost, originUrl);
    return { status };
  }

  // 默认分支：order_fulfill / manual_retry
  let alreadyDeliveredByOther = false;
  if (upOrder.localOrderNo) {
    const res = await finalizeOrderDeliveryWithCards(env, {
      localOrderNo: upOrder.localOrderNo,
      cards,
      upstreamSourceId: sourceId,
      upstreamOrderNo: resolvedUpNo,
      upstreamCostTotal: actualCost,
      upstreamOrderRowId: upOrder.id,
      requireActiveUpstreamOrder: true,
      originUrl,
      rawResponseJson,
    });
    if (res.ok && !res.alreadyDelivered) return { status: 'succeeded' };
    if (res.alreadyDelivered) {
      const current = await findUpstreamOrderByIdRepo(db, upOrder.id);
      if (current?.status === 'succeeded') return { status: 'succeeded' };
      alreadyDeliveredByOther = true;
    }
  }

  const orphanMsg = alreadyDeliveredByOther
    ? `本地订单 ${upOrder.localOrderNo} 已由其他采购尝试或人工补发交付，迟到回执卡密已封存至 orphan 记录`
    : upOrder.localOrderNo
      ? `本地订单 ${upOrder.localOrderNo} 不存在或已退款，无法交付，卡密已保留至 orphan 记录`
      : '上游采购记录缺少归属目标订单号，已转为 orphan 待人工认领';
  const markedOrphan = await updateUpstreamOrderRepo(env, upOrder.id, {
    status: 'orphan',
    upstreamOrderNo: resolvedUpNo,
    upstreamCost: actualCost,
    cardsJson,
    errorMessage: orphanMsg,
    ...(rawResponseJson ? { rawResponseJson } : {}),
  });
  if (!markedOrphan) {
    const current = await findUpstreamOrderByIdRepo(db, upOrder.id);
    if (current?.status === 'succeeded') return { status: 'succeeded' };
    if (current?.status === 'orphan') return { status: 'orphan' };
    return { status: 'pending' };
  }
  void dispatchOpsNotification(env, 'upstream_alert', '【L4 孤儿卡密告警】上游出卡无法交付本地订单', [
    `上游采购单 #${upOrder.id}（${resolvedUpNo}）`,
    orphanMsg,
  ]);
  return { status: 'orphan' };
}

/** 主动轮询单笔待处理/超时上游采购单，并在上游已出卡时自动完结对应归属 */
export async function pollSingleUpstreamOrder(
  env: Env,
  upOrderId: number,
  originUrl = ''
): Promise<{ status: string; cards: string[]; errorMessage: string }> {
  const db = createDb(env.DB);
  const upOrder = await findUpstreamOrderByIdRepo(db, upOrderId);
  if (!upOrder) throw new Error('上游采购记录不存在');
  if (upOrder.status === 'failed') {
    if (upOrder.localOrderNo && ['order_fulfill', 'manual_retry'].includes(upOrder.purpose)) {
      await markPendingOrderFailedRepo(db, upOrder.localOrderNo, upOrder.errorMessage, upOrder.id);
    } else if (upOrder.purpose === 'after_sale_replace' && upOrder.replacementTicketId) {
      await detachFailedReplacementTicketLockRepo(db, upOrder.replacementTicketId, upOrder.id);
    }
  }
  if (
    upOrder.status === 'succeeded' &&
    upOrder.localOrderNo &&
    ['order_fulfill', 'manual_retry'].includes(upOrder.purpose)
  ) {
    const local = await findOrderWithProductWarrantyRepo(db, upOrder.localOrderNo);
    if (local?.order.status !== 'delivered') {
      const stored = await readStoredCredential(env, upOrder.cardsJson, `upstream-cards:${upOrder.id}`);
      const cards = safeJsonParse<string[]>(stored, []);
      const sourceForRecovery = await findUpstreamSourceById(db, upOrder.sourceId);
      const hasForbiddenSample =
        Boolean(sourceForRecovery && sourceForRecovery.adapter_type !== 'mock_sandbox') &&
        cards.some((c) => containsBuiltInSampleCredential(c));
      let alreadyDeliveredByOther = false;
      if (
        !hasForbiddenSample &&
        local &&
        ['paid', 'processing', 'upstream_pending', 'fulfillment_failed'].includes(local.order.status) &&
        hasCompleteUpstreamUnits(cards, upOrder.quantity)
      ) {
        const recovered = await finalizeOrderDeliveryWithCards(env, {
          localOrderNo: upOrder.localOrderNo,
          cards,
          upstreamSourceId: upOrder.sourceId,
          upstreamOrderNo: upOrder.upstreamOrderNo,
          upstreamCostTotal: upOrder.upstreamCost,
          originUrl,
        });
        if (recovered.ok && !recovered.alreadyDelivered) {
          return { status: 'succeeded', cards, errorMessage: '' };
        }
        if (recovered.alreadyDelivered) alreadyDeliveredByOther = true;
      }
      const orphanMsg = hasForbiddenSample
        ? '真实上游采购单恢复交付时检测到内置演示样例卡密，已拦截并封存至 orphan 记录'
        : alreadyDeliveredByOther
          ? `本地订单(${upOrder.localOrderNo})已由其他采购尝试或人工补发交付，迟到恢复凭证已封存至 orphan 待人工核销`
          : `采购单已出卡但本地订单(${upOrder.localOrderNo})无法完成交付（可能存在在途退款或已退款），已转存 orphan 待人工核销`;
      const movedOrphan = await markSucceededUpstreamOrderOrphanRepo(db, upOrder.id, orphanMsg);
      if (movedOrphan) {
        void dispatchOpsNotification(env, 'upstream_alert', '【L4 查单恢复交付冲突】已封存至 orphan', [
          `上游采购单 #${upOrder.id}（${upOrder.localOrderNo}）`,
          orphanMsg,
        ]);
      }
      return { status: 'orphan', cards: [], errorMessage: orphanMsg };
    }
  }
  if (
    upOrder.status === 'succeeded' &&
    upOrder.purpose === 'after_sale_replace' &&
    upOrder.replacementTicketId &&
    upOrder.replacementMailStatus === 'pending'
  ) {
    await sendReplacementMail(env, upOrder.replacementTicketId, originUrl).catch(() => undefined);
  }
  if (!['pending', 'timeout_unknown'].includes(upOrder.status)) {
    return { status: upOrder.status, cards: [], errorMessage: upOrder.errorMessage };
  }

  if (
    upOrder.purpose === 'after_sale_replace' &&
    upOrder.sourceId !== 0 &&
    upOrder.cardsJson &&
    upOrder.cardsJson !== '[]'
  ) {
    const stored = await readStoredCredential(env, upOrder.cardsJson, `upstream-cards:${upOrder.id}`).catch(
      () => '[]'
    );
    const savedCards = safeJsonParse<string[]>(stored, []);
    if (hasReplacementCardsForDeliveryOrQuarantine(savedCards, upOrder.quantity, upOrder.sourceId)) {
      const settledStatus = await deliverReplacementPurchase(
        env,
        upOrder,
        savedCards,
        upOrder.upstreamOrderNo || '',
        Number(upOrder.upstreamCost || 0),
        originUrl
      );
      return {
        status: settledStatus,
        cards: settledStatus === 'succeeded' ? savedCards : [],
        errorMessage: '',
      };
    }
  }

  if (upOrder.sourceId === 0) {
    const staleMsg = '本地卡密库兜底换新超时中断，已自动回退解锁工单';
    const failedStale = await failStaleLocalReplacementOrderRepo(db, upOrderId, staleMsg);
    if (failedStale) {
      const recordedCardIds = Array.from(
        new Set([
          ...parseRecordedLocalReplacementCardIds(failedStale.rawResponseJson),
          ...parseRecordedLocalReplacementCardIds(upOrder.rawResponseJson),
        ])
      );
      if (recordedCardIds.length > 0 && upOrder.replacementOrderNo) {
        await releaseLocalReplacementCardsRepo(db, recordedCardIds, upOrder.replacementOrderNo);
      }
      return { status: 'failed', cards: [], errorMessage: staleMsg };
    }
    const latestLocal = await findUpstreamOrderByIdRepo(db, upOrderId);
    return {
      status: latestLocal?.status ?? 'pending',
      cards: [],
      errorMessage: latestLocal?.errorMessage || '本地卡密库兜底出卡处理中',
    };
  }

  const source = await findUpstreamSourceById(db, upOrder.sourceId);
  if (!source) {
    const orphanMsg = '关联上游货源已被删除，自动终止待查单状态';
    await updateUpstreamOrderRepo(env, upOrderId, { status: 'orphan', errorMessage: orphanMsg });
    return { status: 'orphan', cards: [], errorMessage: orphanMsg };
  }

  const qRes = await queryUpstreamOrder(env, source, {
    outTradeNo: upOrder.idempotencyOutTradeNo,
    upstreamOrderNo: upOrder.upstreamOrderNo || '',
    upstreamItemId: upOrder.upstreamItemId || '',
    quantity: Number(upOrder.quantity || 1),
  });

  if (source.adapter_type !== 'mock_sandbox') {
    const mismatchOutTrade = Boolean(
      qRes.echoedOutTradeNo &&
        upOrder.idempotencyOutTradeNo &&
        qRes.echoedOutTradeNo !== upOrder.idempotencyOutTradeNo &&
        qRes.echoedOutTradeNo !== upOrder.localOrderNo
    );
    const mismatchBound = Boolean(
      qRes.upstreamOrderNo && upOrder.upstreamOrderNo && upOrder.upstreamOrderNo !== qRes.upstreamOrderNo
    );
    const conflictOther =
      !mismatchOutTrade && !mismatchBound && qRes.upstreamOrderNo
        ? await findConflictingUpstreamOrderNoRepo(db, source.id, qRes.upstreamOrderNo, upOrder.id)
        : null;
    if (mismatchOutTrade || mismatchBound || conflictOther) {
      const conflictMsg = mismatchOutTrade
        ? `上游查单返回商户单号（${qRes.echoedOutTradeNo}）与已绑定采购幂等单号（${upOrder.idempotencyOutTradeNo}）不一致，已转 orphan 隔离待核查`
        : mismatchBound
          ? `上游查单返回单号（${qRes.upstreamOrderNo}）与已绑定单号（${upOrder.upstreamOrderNo}）不一致，已转 orphan 隔离待核查`
          : `上游查单返回单号（${qRes.upstreamOrderNo}）已被同源其他采购记录占用，已转 orphan 隔离待核查`;
      await updateUpstreamOrderRepo(env, upOrderId, {
        status: 'orphan',
        ...(qRes.cards.length > 0 ? { cardsJson: JSON.stringify(qRes.cards) } : {}),
        errorMessage: conflictMsg,
      });
      void dispatchOpsNotification(env, 'upstream_alert', '【L4 查单单号冲突拦截】已封存至 orphan', [
        `上游采购单 #${upOrderId}（${upOrder.localOrderNo || upOrder.idempotencyOutTradeNo}）`,
        conflictMsg,
      ]);
      return { status: 'orphan', cards: [], errorMessage: conflictMsg };
    }
  }

  const canQuarantineReplacementDup =
    qRes.status === 'pending' &&
    upOrder.purpose === 'after_sale_replace' &&
    qRes.cards.length > 0 &&
    hasReplacementCardsForDeliveryOrQuarantine(qRes.cards, upOrder.quantity, source.id);

  if ((qRes.status === 'succeeded' && qRes.cards.length > 0) || canQuarantineReplacementDup) {
    const settled = await settleAsyncUpstreamCardsOutcome(env, {
      upOrder,
      sourceId: source.id,
      cards: qRes.cards,
      upstreamOrderNo: qRes.upstreamOrderNo,
      actualCost: qRes.actualCost > 0 ? qRes.actualCost : Number(upOrder.upstreamCost || 0),
      originUrl,
      rawResponseJson: JSON.stringify(qRes.rawResponse),
    });
    if (settled.status !== 'pending') {
      return {
        status: settled.status,
        cards: settled.status === 'succeeded' ? qRes.cards : [],
        errorMessage: settled.status === 'orphan' ? qRes.errorMessage : '',
      };
    }
    qRes.errorMessage = `上游查单凭证数量或唯一性不满足采购件数（收到 ${qRes.cards.length} 件，需 ${upOrder.quantity} 件不同凭证），等待完整回执`;
  }

  if (qRes.status === 'failed') {
    const updated = await updateUpstreamOrderRepo(env, upOrderId, {
      status: 'failed',
      errorMessage: qRes.errorMessage,
    });
    if (!updated) {
      const current = await findUpstreamOrderByIdRepo(db, upOrderId);
      return { status: current?.status ?? 'pending', cards: [], errorMessage: current?.errorMessage ?? '' };
    }
    if (upOrder.localOrderNo && ['order_fulfill', 'manual_retry'].includes(upOrder.purpose)) {
      await markPendingOrderFailedRepo(db, upOrder.localOrderNo, qRes.errorMessage, upOrder.id);
    } else if (upOrder.purpose === 'after_sale_replace' && upOrder.replacementTicketId) {
      await detachFailedReplacementTicketLockRepo(db, upOrder.replacementTicketId, upOrder.id);
    }
    return { status: 'failed', cards: [], errorMessage: qRes.errorMessage };
  }

  const bump = await bumpUpstreamOrderRetryRepo(
    db,
    upOrderId,
    qRes.errorMessage || '上游处理中',
    qRes.upstreamOrderNo || undefined
  );
  if (!bump.retryCount) {
    const current = await findUpstreamOrderByIdRepo(db, upOrderId);
    return { status: current?.status ?? 'pending', cards: [], errorMessage: current?.errorMessage ?? '' };
  }
  if (bump.markedOrphan) {
    void dispatchOpsNotification(env, 'upstream_alert', '【L4 上游轮询超时】采购单已转为 orphan', [
      `上游采购单 #${upOrderId}（${upOrder.localOrderNo || upOrder.idempotencyOutTradeNo}）轮询已达 ${bump.retryCount} 次上限`,
      `最近信息：${qRes.errorMessage || '仍处于 pending'}`,
    ]);
    return { status: 'orphan', cards: [], errorMessage: qRes.errorMessage };
  }

  return { status: 'pending', cards: [], errorMessage: qRes.errorMessage };
}

/** Cloudflare Workers Cron 定时轮询 pending / timeout_unknown 状态的上游采购单 */
export async function runScheduledUpstreamOrderPoll(env: Env): Promise<void> {
  const ids = await listPendingUpstreamOrderIdsRepo(createDb(env.DB), 25);
  for (const id of ids) {
    await pollSingleUpstreamOrder(env, id).catch((e) =>
      console.error(`Cron poll upstream_order #${id} failed:`, e)
    );
  }
}
