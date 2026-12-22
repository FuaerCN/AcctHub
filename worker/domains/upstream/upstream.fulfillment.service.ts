import type { SQL } from 'drizzle-orm';
import type { Env } from '../../env';
import {
  containsBuiltInSampleCredential,
  readStoredCredential,
  sealDeliveryPayload,
} from '../../infra/credential-storage';
import { encryptSecret } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { type QueuedMailResult, sendQueuedOrderEmails } from '../../infra/mail.outbox';
import { dispatchOpsNotification } from '../../infra/notify';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { settleAffiliateRewardForOrder } from '../account/affiliate.service';
import { dispatchBusinessWebhookEvent } from '../webhooks/webhooks.service';
import { decrementBindingCachedStockRepo } from './upstream.bindings.repo';
import { settleDeferredDeliveredOrderProfits } from './upstream.deferred-profit.service';
import {
  hasCompleteUpstreamUnits,
  isSupplierProcurementEnabled,
  placeUpstreamOrder,
} from './upstream.order.adapter';
import {
  claimUpstreamOrderRepo,
  countUpstreamAttemptsForOrderRepo,
  finalizeOrderDeliveredCasRepo,
  findBlockingUpstreamAttemptRepo,
  findCandidateBindingRowsRepo,
  findConflictingUpstreamOrderNoRepo,
  findOrderWithProductWarrantyRepo,
  isUpstreamOnlySpecRepo,
  updateUpstreamOrderRepo,
} from './upstream.orders.repo';
import { findUpstreamSourceById } from './upstream.repo';
import type { UpstreamSourceRow } from './upstream.types';

export { pollSingleUpstreamOrder, runScheduledUpstreamOrderPoll } from './upstream.poll.service';

export interface ActiveBindingWithSource {
  binding_id: number;
  product_id: number;
  spec_id: string;
  source_id: number;
  upstream_item_id: string;
  upstream_spec_id: string;
  fulfillment_mode: 'upstream_only' | 'local_first' | string;
  routing_strategy: 'priority' | 'lowest_cost' | string;
  priority: number;
  cached_cost: number;
  cached_stock: number;
  is_enabled: number;
  circuit_broken_reason: string;
  source: UpstreamSourceRow;
}

export interface UpstreamFulfillmentOutcome {
  status: 'delivered' | 'upstream_pending' | 'failed';
  cards: string[];
  upstreamSourceId: number | null;
  upstreamSourceName: string;
  upstreamOrderNo: string;
  upstreamCostTotal: number;
  errorMessage: string;
  upstreamOrderRowId: number | null;
  replayed?: boolean;
}

/**
 * 加载某商品规格下所有启用、未熔断且余额可覆盖本单的上游候选路由，
 * 并按 routing_strategy（最低成本或优先级）排序。
 */
export async function getCandidateBindingsForSpec(
  env: Env,
  productId: number,
  specId: string,
  qty = 1,
  opts?: { includeZeroStock?: boolean; specificSourceId?: number }
): Promise<ActiveBindingWithSource[]> {
  const db = createDb(env.DB);
  const rows = await findCandidateBindingRowsRepo(db, productId, specId);
  const upstreamOnly = await isUpstreamOnlySpecRepo(db, productId, specId);

  const list: ActiveBindingWithSource[] = [];
  for (const { binding: b, source } of rows) {
    if (!isSupplierProcurementEnabled(env, source)) continue;
    if (upstreamOnly && b.fulfillmentMode !== 'upstream_only') continue;
    if (opts?.specificSourceId && b.sourceId !== opts.specificSourceId) continue;
    const cachedCost = Number(b.cachedCost || 0);
    const cachedStock = Number(b.cachedStock || 0);
    const cachedBal =
      source.cached_balance !== null && source.cached_balance !== undefined
        ? Number(source.cached_balance)
        : null;

    if (!opts?.includeZeroStock && cachedStock < qty) continue;
    if (cachedBal !== null && cachedCost > 0 && cachedBal + 0.001 < cachedCost * qty) continue;

    list.push({
      binding_id: b.id,
      product_id: b.productId,
      spec_id: b.specId,
      source_id: b.sourceId,
      upstream_item_id: b.upstreamItemId,
      upstream_spec_id: b.upstreamSpecId || '',
      fulfillment_mode: b.fulfillmentMode || 'local_first',
      routing_strategy: b.routingStrategy || 'priority',
      priority: Number(b.priority ?? 10),
      cached_cost: cachedCost,
      cached_stock: cachedStock,
      is_enabled: b.isEnabled,
      circuit_broken_reason: b.circuitBrokenReason || '',
      source,
    });
  }

  const useLowestCost = list.some((b) => b.routing_strategy === 'lowest_cost');
  list.sort((a, b) => {
    if (useLowestCost && a.cached_cost !== b.cached_cost) return a.cached_cost - b.cached_cost;
    if (a.priority !== b.priority) return a.priority - b.priority;
    return a.cached_cost - b.cached_cost;
  });

  return list;
}

/** 实时向上游多源采购（支持明确失败自动切源，超时/异步态严禁切源以防双重采购） */
export async function executeUpstreamProcurement(
  env: Env,
  params: {
    localOrderNo: string;
    productId: number;
    specId: string;
    quantity: number;
    contactEmail: string;
    originUrl: string;
    purpose?: 'order_fulfill' | 'manual_retry' | 'restock_pull' | 'after_sale_replace';
    specificSourceId?: number;
    customInputs?: Record<string, string>;
    guard?: SQL;
    renewLease?: () => Promise<void>;
  }
): Promise<UpstreamFulfillmentOutcome> {
  const db = createDb(env.DB);
  const replay = async (): Promise<UpstreamFulfillmentOutcome | null> => {
    const attempt = await findBlockingUpstreamAttemptRepo(db, params.localOrderNo);
    if (!attempt) return null;
    if (attempt.status === 'succeeded') {
      const stored = await readStoredCredential(
        env,
        attempt.cardsJson || '[]',
        `upstream-cards:${attempt.id}`
      );
      const cards = safeJsonParse<string[]>(stored, []);
      if (hasCompleteUpstreamUnits(cards, params.quantity)) {
        return {
          status: 'delivered',
          cards,
          upstreamSourceId: attempt.sourceId,
          upstreamSourceName: attempt.sourceName,
          upstreamOrderNo: attempt.upstreamOrderNo,
          upstreamCostTotal: attempt.upstreamCost,
          errorMessage: '',
          upstreamOrderRowId: attempt.id,
          replayed: true,
        };
      }
    }
    return {
      status: 'upstream_pending',
      cards: [],
      upstreamSourceId: attempt.sourceId,
      upstreamSourceName: attempt.sourceName,
      upstreamOrderNo: attempt.upstreamOrderNo,
      upstreamCostTotal: attempt.upstreamCost,
      errorMessage: attempt.errorMessage || '已有采购待核对，使用原采购记录查单',
      upstreamOrderRowId: attempt.id,
    };
  };
  // 先记录当前序号，再查活动采购。并发调用会争用唯一采购号，不能各开一单。
  let attemptSeq = await countUpstreamAttemptsForOrderRepo(db, params.localOrderNo);
  const existing = await replay();
  if (existing) return existing;
  const candidates = await getCandidateBindingsForSpec(
    env,
    params.productId,
    params.specId,
    params.quantity,
    { specificSourceId: params.specificSourceId }
  );

  if (candidates.length === 0) {
    return {
      status: 'failed',
      cards: [],
      upstreamSourceId: null,
      upstreamSourceName: '',
      upstreamOrderNo: '',
      upstreamCostTotal: 0,
      errorMessage: '所有绑定的上游货源当前均无库存、已熔断或上游余额不足',
      upstreamOrderRowId: null,
    };
  }

  const errors: string[] = [];

  for (const cand of candidates) {
    await params.renewLease?.();
    attemptSeq += 1;
    const outTradeNo = `${params.localOrderNo}-A${attemptSeq}`;
    const webhookUrl = `${params.originUrl.replace(/\/$/, '')}/api/webhooks/upstream/${cand.source_id}`;

    const upOrderRowId = await claimUpstreamOrderRepo(
      db,
      {
        localOrderNo: params.localOrderNo,
        attemptNo: attemptSeq,
        idempotencyOutTradeNo: outTradeNo,
        sourceId: cand.source_id,
        sourceName: cand.source.name,
        bindingId: cand.binding_id,
        productId: params.productId,
        specId: params.specId,
        upstreamItemId: cand.upstream_item_id,
        upstreamSpecId: cand.upstream_spec_id,
        quantity: params.quantity,
        upstreamCost: Number((cand.cached_cost * params.quantity).toFixed(2)),
        status: 'pending',
        purpose: params.purpose || 'order_fulfill',
      },
      params.guard
    );
    if (!upOrderRowId) {
      const current = await replay();
      if (current) return current;
      return {
        status: 'upstream_pending',
        cards: [],
        upstreamSourceId: null,
        upstreamSourceName: '',
        upstreamOrderNo: '',
        upstreamCostTotal: 0,
        errorMessage: '采购正在核对，请使用原单查单',
        upstreamOrderRowId: null,
      };
    }

    const res = await placeUpstreamOrder(env, cand.source, {
      upstreamItemId: cand.upstream_item_id,
      upstreamSpecId: cand.upstream_spec_id || undefined,
      quantity: params.quantity,
      outTradeNo,
      contactEmail: params.contactEmail,
      webhookUrl,
      unitCostHint: cand.cached_cost,
      customInputs: params.customInputs,
    }).catch(() => ({
      status: 'timeout_unknown' as const,
      upstreamOrderNo: '',
      cards: [],
      actualCost: Number((cand.cached_cost * params.quantity).toFixed(2)),
      errorMessage: '供应商受理状态待核对',
      rawResponse: {},
    }));

    if (cand.source.adapter_type !== 'mock_sandbox') {
      const echoedOutTradeNo = 'echoedOutTradeNo' in res ? (res.echoedOutTradeNo || '').trim() : '';
      const mismatchOutTrade = Boolean(
        echoedOutTradeNo && echoedOutTradeNo !== outTradeNo && echoedOutTradeNo !== params.localOrderNo
      );
      const conflictRow =
        !mismatchOutTrade && res.upstreamOrderNo
          ? await findConflictingUpstreamOrderNoRepo(db, cand.source_id, res.upstreamOrderNo, upOrderRowId)
          : null;
      if (mismatchOutTrade || conflictRow) {
        const conflictMsg = mismatchOutTrade
          ? `上游下单返回商户单号（${echoedOutTradeNo}）与本次采购幂等单号（${outTradeNo}）不一致，已转 orphan 隔离待核查`
          : `上游下单返回单号（${res.upstreamOrderNo}）已被同源其他采购记录占用，已转 orphan 隔离待核查`;
        await updateUpstreamOrderRepo(env, upOrderRowId, {
          status: 'orphan',
          upstreamCost: res.actualCost,
          ...(res.cards.length > 0 ? { cardsJson: JSON.stringify(res.cards) } : {}),
          errorMessage: conflictMsg,
          rawResponseJson: JSON.stringify(res.rawResponse),
        });
        void dispatchOpsNotification(env, 'upstream_alert', '【L4 同步下单单号冲突拦截】已封存至 orphan', [
          `货源：${cand.source.name}`,
          `关联订单：${params.localOrderNo}（${mismatchOutTrade ? `错配商户单号 ${echoedOutTradeNo}` : `冲突上游单号 ${res.upstreamOrderNo}`}）`,
          conflictMsg,
        ]);
        return {
          status: 'failed',
          cards: [],
          upstreamSourceId: cand.source_id,
          upstreamSourceName: cand.source.name,
          upstreamOrderNo: '',
          upstreamCostTotal: res.actualCost,
          errorMessage: conflictMsg,
          upstreamOrderRowId: upOrderRowId,
        };
      }
    }

    if (res.status === 'succeeded' && hasCompleteUpstreamUnits(res.cards, params.quantity)) {
      if (
        cand.source.adapter_type !== 'mock_sandbox' &&
        res.cards.some((c) => containsBuiltInSampleCredential(c))
      ) {
        const sampleMsg = '真实上游渠道返回内置演示样例卡密，已拦截交付并封存至 orphan 记录';
        await updateUpstreamOrderRepo(env, upOrderRowId, {
          status: 'orphan',
          upstreamOrderNo: res.upstreamOrderNo,
          upstreamCost: res.actualCost,
          cardsJson: JSON.stringify(res.cards),
          errorMessage: sampleMsg,
          rawResponseJson: JSON.stringify(res.rawResponse),
        });
        void dispatchOpsNotification(env, 'upstream_alert', '【L4 样例凭证拦截告警】真实上游返回演示卡密', [
          `货源：${cand.source.name}`,
          `关联订单：${params.localOrderNo}（上游单号 ${res.upstreamOrderNo || outTradeNo}）`,
          sampleMsg,
        ]);
        return {
          status: 'failed',
          cards: [],
          upstreamSourceId: cand.source_id,
          upstreamSourceName: cand.source.name,
          upstreamOrderNo: res.upstreamOrderNo,
          upstreamCostTotal: res.actualCost,
          errorMessage: sampleMsg,
          upstreamOrderRowId: upOrderRowId,
        };
      }

      const recorded = await updateUpstreamOrderRepo(env, upOrderRowId, {
        status: 'succeeded',
        upstreamOrderNo: res.upstreamOrderNo,
        upstreamCost: res.actualCost,
        cardsJson: JSON.stringify(res.cards),
        rawResponseJson: JSON.stringify(res.rawResponse),
      });
      if (!recorded) {
        const current = await replay();
        if (current) return current;
        return {
          status: 'upstream_pending',
          cards: [],
          upstreamSourceId: cand.source_id,
          upstreamSourceName: cand.source.name,
          upstreamOrderNo: res.upstreamOrderNo,
          upstreamCostTotal: res.actualCost,
          errorMessage: '采购单状态已被并发更新，请以采购台账为准核对',
          upstreamOrderRowId: upOrderRowId,
        };
      }

      const freshSrc = await findUpstreamSourceById(db, cand.source_id);
      if (
        freshSrc?.cached_balance !== null &&
        freshSrc?.cached_balance !== undefined &&
        freshSrc.low_balance_threshold > 0 &&
        freshSrc.cached_balance < freshSrc.low_balance_threshold
      ) {
        void dispatchOpsNotification(env, 'upstream_alert', '上游出卡后余额低位预警', [
          `货源：${cand.source.name}`,
          `扣款后余额：¥${Number(freshSrc.cached_balance).toFixed(2)}（预警线 ¥${freshSrc.low_balance_threshold}）`,
          `关联订单：${params.localOrderNo}（上游单号 ${res.upstreamOrderNo}）`,
        ]);
      }

      return {
        status: 'delivered',
        cards: res.cards,
        upstreamSourceId: cand.source_id,
        upstreamSourceName: cand.source.name,
        upstreamOrderNo: res.upstreamOrderNo,
        upstreamCostTotal: res.actualCost,
        errorMessage: '',
        upstreamOrderRowId: upOrderRowId,
      };
    }

    if (res.status !== 'failed') {
      const movedPending = await updateUpstreamOrderRepo(env, upOrderRowId, {
        status: res.status === 'timeout_unknown' ? res.status : 'pending',
        upstreamOrderNo: res.upstreamOrderNo,
        upstreamCost: res.actualCost,
        errorMessage: res.errorMessage,
        rawResponseJson: JSON.stringify(res.rawResponse),
      });
      if (!movedPending) {
        const current = await replay();
        if (current) return current;
      }
      return {
        status: 'upstream_pending',
        cards: [],
        upstreamSourceId: cand.source_id,
        upstreamSourceName: cand.source.name,
        upstreamOrderNo: res.upstreamOrderNo,
        upstreamCostTotal: res.actualCost,
        errorMessage: res.errorMessage,
        upstreamOrderRowId: upOrderRowId,
      };
    }

    const rejected = await updateUpstreamOrderRepo(env, upOrderRowId, {
      status: 'failed',
      upstreamOrderNo: res.upstreamOrderNo,
      errorMessage: res.errorMessage,
      rawResponseJson: JSON.stringify(res.rawResponse),
    });
    if (!rejected) {
      const current = await replay();
      if (current) return current;
    }
    errors.push(`[${cand.source.name}] ${res.errorMessage}`);
  }

  return {
    status: 'failed',
    cards: [],
    upstreamSourceId: null,
    upstreamSourceName: '',
    upstreamOrderNo: '',
    upstreamCostTotal: 0,
    errorMessage: errors.join('；') || '上游采购失败',
    upstreamOrderRowId: null,
  };
}

/** 幂等完结上游交付订单（CAS 防覆盖已退款订单 + 触发分站白标交付邮件） */
export async function finalizeOrderDeliveryWithCards(
  env: Env,
  params: {
    localOrderNo: string;
    cards: string[];
    upstreamSourceId?: number | null;
    upstreamOrderNo?: string;
    upstreamCostTotal?: number;
    upstreamOrderRowId?: number | null;
    requireActiveUpstreamOrder?: boolean;
    resetUpstreamAttribution?: boolean;
    originUrl?: string;
    rawResponseJson?: string;
  }
): Promise<{ ok: boolean; alreadyDelivered?: boolean; mail_status?: QueuedMailResult['mail_status'] }> {
  const db = createDb(env.DB);
  const found = await findOrderWithProductWarrantyRepo(db, params.localOrderNo);
  if (!found) return { ok: false };

  const order = found.order;
  if (order.status === 'delivered') {
    return { ok: true, alreadyDelivered: true };
  }
  if (
    !['paid', 'processing', 'upstream_pending', 'fulfillment_failed'].includes(order.status) ||
    !hasCompleteUpstreamUnits(params.cards, order.quantity)
  ) {
    return { ok: false };
  }

  const payload = params.cards.join('\n');
  const [sealedPayload, cardsJsonEncrypted, rawResponseJsonEncrypted] = await Promise.all([
    sealDeliveryPayload(env, params.localOrderNo, payload),
    params.upstreamOrderRowId
      ? encryptSecret(env, JSON.stringify(params.cards), `upstream-cards:${params.upstreamOrderRowId}`)
      : Promise.resolve(undefined),
    params.upstreamOrderRowId && params.rawResponseJson !== undefined
      ? encryptSecret(env, params.rawResponseJson, `upstream-response:${params.upstreamOrderRowId}`)
      : Promise.resolve(undefined),
  ]);
  const casResult = await finalizeOrderDeliveredCasRepo(db, {
    localOrderNo: params.localOrderNo,
    payload: sealedPayload,
    upstreamSourceId: params.upstreamSourceId,
    upstreamOrderNo: params.upstreamOrderNo,
    upstreamCostTotal: params.upstreamCostTotal,
    expectedActiveUpstreamOrderId: params.requireActiveUpstreamOrder ? params.upstreamOrderRowId : null,
    resetUpstreamAttribution: params.resetUpstreamAttribution,
    ...(params.upstreamOrderRowId && cardsJsonEncrypted
      ? {
          completeUpstreamOrder: {
            id: params.upstreamOrderRowId,
            upstreamOrderNo: params.upstreamOrderNo,
            upstreamCost: params.upstreamCostTotal,
            cardsJsonEncrypted,
            rawResponseJsonEncrypted,
          },
        }
      : {}),
  });
  if (!casResult.delivered) {
    const latest = await findOrderWithProductWarrantyRepo(db, params.localOrderNo);
    if (latest?.order.status === 'delivered') {
      return { ok: true, alreadyDelivered: true };
    }
    return { ok: false };
  }
  bumpEdgeCacheVersion({ scope: 'catalog' });
  if (casResult.settledBinding) {
    await decrementBindingCachedStockRepo(
      db,
      casResult.settledBinding.bindingId,
      casResult.settledBinding.quantity
    );
  }

  // 延迟分润收口：统一委托公共模块补结代理分润（与入站 Webhook 履约同源对齐）
  await settleDeferredDeliveredOrderProfits(env, db, {
    order,
    prodSpecsJson: found.prodSpecsJson,
  });

  if (Number(order.productOwnerAgentId || 0) === 0) {
    await dispatchBusinessWebhookEvent(env, 'order.delivered', {
      order_no: order.orderNo,
      public_order_no: order.publicOrderNo || order.orderNo,
      product_id: order.productId,
      product_title: order.productTitle,
      spec_id: order.specId,
      quantity: Math.max(1, Number(order.quantity || 1)),
      total_amount: Number(order.totalAmount || 0),
      contact_email: order.contactEmail || '',
      status: 'delivered',
      custom_inputs: safeJsonParse<Record<string, string>>(order.customInputsJson || '{}', {}),
    }).catch(() => undefined);
  }

  if ((order.channel || 'web') !== 'reseller_api') {
    await settleAffiliateRewardForOrder(env, params.localOrderNo).catch(() => undefined);
    if (order.publicOrderNo) {
      const mail = await sendQueuedOrderEmails(env, order.agentId ?? 0, order.publicOrderNo).catch(
        () => undefined
      );
      return { ok: true, mail_status: mail?.mail_status ?? ('pending' as const) };
    }
  }

  return { ok: true, mail_status: 'disabled' as const };
}
