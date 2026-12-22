import type { Env } from '../../env';
import { type AuditActorContext, recordAdminAudit } from '../../infra/audit';
import { isBuiltInSampleCredential } from '../../infra/credential-storage';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { dispatchOpsNotification } from '../../infra/notify';
import { findOrderByNo } from '../payment/payment.order.repo';
import { readOrderRefund } from '../refund/refund.repo';
import { verifyAndParseUpstreamWebhook } from './upstream.catalog.adapter';
import { executeUpstreamProcurement, finalizeOrderDeliveryWithCards } from './upstream.fulfillment.service';
import { hasCompleteUpstreamUnits } from './upstream.order.adapter';
import {
  findConflictingUpstreamOrderNoRepo,
  findUpstreamOrderByIdRepo,
  findUpstreamOrderForWebhookRepo,
  markPendingOrderFailedRepo,
  markSucceededUpstreamOrderOrphanRepo,
  quarantineFailedUpstreamOrderCardsRepo,
  updateOrderUpstreamStateRepo,
  updateUpstreamOrderRepo,
} from './upstream.orders.repo';
import {
  getUpstreamDeliveredProfitAggRepo,
  listExceptionOrdersRepo,
  listUpstreamOrdersLedgerRepo,
} from './upstream.poll.repo';
import { settleAsyncUpstreamCardsOutcome } from './upstream.poll.service';
import {
  bindUpstreamWebhookReceiptOrderRepo,
  findBoundUpstreamWebhookReceiptOrderIdRepo,
  verifyOrBindUpstreamWebhookNonceRepo,
} from './upstream.receipt.repo';
import { detachFailedReplacementTicketLockRepo } from './upstream.replacement.repo';
import { hasReplacementCardsForDeliveryOrQuarantine } from './upstream.replacement-delivery.service';
import { findUpstreamSourceById } from './upstream.repo';

/** 接收并验签处理上游异步发货 Webhook 回调 */
export async function processUpstreamWebhook(
  env: Env,
  sourceId: number,
  body: Record<string, unknown>,
  headers: Headers,
  originUrl: string
): Promise<{ status: number; body: Record<string, unknown> }> {
  const db = createDb(env.DB);
  const source = await findUpstreamSourceById(db, sourceId);
  if (!source) return { status: 404, body: { error: '上游源不存在' } };

  const parsed = await verifyAndParseUpstreamWebhook(env, source, body, headers);
  if (!parsed.verified) {
    return { status: 401, body: { error: parsed.error || '签名校验失败' } };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const receiptExpiresAtSec = nowSec + 24 * 3600;
  if (parsed.nonce && parsed.signature) {
    const nonceOk = await verifyOrBindUpstreamWebhookNonceRepo(
      db,
      sourceId,
      parsed.nonce,
      parsed.signature,
      nowSec,
      receiptExpiresAtSec
    );
    if (!nonceOk) {
      return {
        status: 409,
        body: { error: '检测到上游回调 Nonce 被复用于不同签名报文，已拦截重放' },
      };
    }
  }

  const boundOrderId = parsed.signature
    ? await findBoundUpstreamWebhookReceiptOrderIdRepo(db, sourceId, parsed.signature, nowSec)
    : null;
  const upOrder = boundOrderId
    ? await findUpstreamOrderByIdRepo(db, boundOrderId)
    : await findUpstreamOrderForWebhookRepo(db, sourceId, parsed.outTradeNo, parsed.upstreamOrderNo);
  if (!upOrder) return { status: 404, body: { error: '未匹配到对应的上游采购订单' } };

  if (
    source.adapter_type !== 'mock_sandbox' &&
    upOrder.upstreamOrderNo &&
    parsed.upstreamOrderNo &&
    upOrder.upstreamOrderNo !== parsed.upstreamOrderNo
  ) {
    return {
      status: 409,
      body: { error: '上游回调单号与已绑定采购单号不一致，已拦截防错配交付' },
    };
  }
  if (
    source.adapter_type !== 'mock_sandbox' &&
    parsed.outTradeNo &&
    upOrder.idempotencyOutTradeNo &&
    parsed.outTradeNo !== upOrder.idempotencyOutTradeNo &&
    parsed.outTradeNo !== upOrder.localOrderNo
  ) {
    return {
      status: 409,
      body: { error: '上游回调商户单号与已绑定采购幂等单号不一致，已拦截防错配交付' },
    };
  }
  if (source.adapter_type !== 'mock_sandbox' && parsed.upstreamOrderNo) {
    const conflictRow = await findConflictingUpstreamOrderNoRepo(
      db,
      sourceId,
      parsed.upstreamOrderNo,
      upOrder.id
    );
    if (conflictRow) {
      return {
        status: 409,
        body: { error: '上游回调单号已被同源其他采购记录占用，已拦截防重放串单' },
      };
    }
  }

  if (parsed.signature && !boundOrderId) {
    const ownerId = await bindUpstreamWebhookReceiptOrderRepo(
      db,
      sourceId,
      parsed.signature,
      upOrder.id,
      nowSec,
      receiptExpiresAtSec
    );
    if (ownerId !== null && ownerId !== upOrder.id) {
      return {
        status: 409,
        body: { error: '上游回调签名回执已绑定其他采购尝试，已拦截跨尝试重放串单' },
      };
    }
  }

  const localOrderNo = upOrder.localOrderNo || '';
  if (upOrder.status === 'succeeded' || upOrder.status === 'orphan') {
    return {
      status: 200,
      body: {
        code: 200,
        ok: true,
        status: upOrder.status === 'succeeded' ? 'delivered' : 'orphan',
        order_no: localOrderNo,
      },
    };
  }
  if (upOrder.status === 'failed') {
    if (parsed.cards.length > 0) {
      const lateMsg = `已判定失败的采购单迟到收到上游出卡回执，已加密封存至 orphan 记录以隔离在途重试或退款单`;
      const quarantined = await quarantineFailedUpstreamOrderCardsRepo(env, upOrder.id, {
        upstreamOrderNo: parsed.upstreamOrderNo || upOrder.upstreamOrderNo || '',
        upstreamCost: parsed.actualCost || Number(upOrder.upstreamCost || 0),
        cardsJson: JSON.stringify(parsed.cards),
        errorMessage: lateMsg,
        rawResponseJson: JSON.stringify(body),
      });
      if (quarantined) {
        void dispatchOpsNotification(env, 'upstream_alert', '【L4 终态失败单迟到出卡隔离】已封存至 orphan', [
          `上游采购单 #${upOrder.id}（${localOrderNo || upOrder.idempotencyOutTradeNo}）`,
          lateMsg,
        ]);
      }
      return {
        status: 200,
        body: { code: 200, ok: true, status: 'orphan', order_no: localOrderNo },
      };
    }
    return {
      status: 200,
      body: { code: 200, ok: true, status: 'failed', order_no: localOrderNo },
    };
  }

  if (parsed.status === 'succeeded' && parsed.cards.length > 0) {
    const canSettleOrQuarantineReplacement =
      upOrder.purpose === 'after_sale_replace' &&
      hasReplacementCardsForDeliveryOrQuarantine(parsed.cards, upOrder.quantity, upOrder.sourceId);
    if (!hasCompleteUpstreamUnits(parsed.cards, upOrder.quantity) && !canSettleOrQuarantineReplacement) {
      const updated = await updateUpstreamOrderRepo(env, upOrder.id, {
        ...(parsed.upstreamOrderNo && !upOrder.upstreamOrderNo
          ? { upstreamOrderNo: parsed.upstreamOrderNo }
          : {}),
        errorMessage: `上游回调凭证数量或唯一性不满足采购件数（收到 ${parsed.cards.length} 件，需 ${upOrder.quantity} 件不同凭证），等待完整回执`,
        rawResponseJson: JSON.stringify(body),
      });
      if (!updated) {
        const current = await findUpstreamOrderByIdRepo(db, upOrder.id);
        const status = current?.status === 'succeeded' ? 'delivered' : (current?.status ?? 'pending');
        return {
          status: 200,
          body: { code: 200, ok: true, status, order_no: localOrderNo },
        };
      }
      return {
        status: 200,
        body: { code: 200, ok: true, status: 'pending', order_no: localOrderNo },
      };
    }
    const settled = await settleAsyncUpstreamCardsOutcome(env, {
      upOrder,
      sourceId,
      cards: parsed.cards,
      upstreamOrderNo: parsed.upstreamOrderNo || upOrder.upstreamOrderNo || '',
      actualCost: parsed.actualCost || Number(upOrder.upstreamCost || 0),
      originUrl,
      rawResponseJson: JSON.stringify(body),
    });
    return {
      status: 200,
      body: {
        code: 200,
        ok: true,
        status: settled.status === 'succeeded' ? 'delivered' : settled.status,
        order_no: localOrderNo,
      },
    };
  }

  if (parsed.status === 'failed') {
    const errMsg =
      (parsed.error || String(body.msg ?? body.message ?? body.error ?? '')).trim() ||
      '上游异步回调通知发货失败';
    const updated = await updateUpstreamOrderRepo(env, upOrder.id, {
      status: 'failed',
      ...(parsed.upstreamOrderNo && !upOrder.upstreamOrderNo
        ? { upstreamOrderNo: parsed.upstreamOrderNo }
        : {}),
      errorMessage: errMsg,
      rawResponseJson: JSON.stringify(body),
    });
    if (!updated) {
      const current = await findUpstreamOrderByIdRepo(db, upOrder.id);
      const status = current?.status === 'succeeded' ? 'delivered' : (current?.status ?? 'pending');
      return { status: 200, body: { code: 200, ok: true, status, order_no: localOrderNo } };
    }
    if (localOrderNo && ['order_fulfill', 'manual_retry'].includes(upOrder.purpose)) {
      await markPendingOrderFailedRepo(db, localOrderNo, errMsg, upOrder.id);
    } else if (upOrder.purpose === 'after_sale_replace' && upOrder.replacementTicketId) {
      await detachFailedReplacementTicketLockRepo(db, upOrder.replacementTicketId, upOrder.id);
    }
    return { status: 200, body: { code: 200, ok: true, status: 'failed', order_no: localOrderNo } };
  }

  if (parsed.error || (parsed.upstreamOrderNo && !upOrder.upstreamOrderNo)) {
    await updateUpstreamOrderRepo(env, upOrder.id, {
      ...(parsed.upstreamOrderNo && !upOrder.upstreamOrderNo
        ? { upstreamOrderNo: parsed.upstreamOrderNo }
        : {}),
      ...(parsed.error ? { errorMessage: parsed.error.slice(0, 300) } : {}),
      rawResponseJson: JSON.stringify(body),
    });
    if (parsed.error?.includes('已拦截交付待人工核对')) {
      void dispatchOpsNotification(env, 'upstream_alert', '【L4 异常回调凭证拦截】失败或错误回执附带凭证', [
        `上游采购单 #${upOrder.id}（${localOrderNo || upOrder.idempotencyOutTradeNo}）`,
        parsed.error,
      ]);
    }
  }
  return {
    status: 200,
    body: {
      code: 200,
      ok: true,
      status: 'pending',
      order_no: localOrderNo,
      ...(parsed.error ? { warning: parsed.error } : {}),
    },
  };
}

/** 查询上游采购台账、异常待恢复订单队列与已交付净利润汇总 */
export async function getUpstreamOrdersLedger(env: Env) {
  const db = createDb(env.DB);
  const [upOrders, exceptionOrders, profitAgg] = await Promise.all([
    listUpstreamOrdersLedgerRepo(db, 100),
    listExceptionOrdersRepo(db, 80),
    getUpstreamDeliveredProfitAggRepo(db),
  ]);

  const rev = Number(profitAgg?.grossRevenue || 0);
  const comm = Number(profitAgg?.totalCommission || 0);
  const cost = Number(profitAgg?.totalUpstreamCost || 0);

  return {
    upstream_orders: upOrders,
    exception_orders: exceptionOrders,
    profit_summary: {
      delivered_count: Number(profitAgg?.count || 0),
      gross_revenue: Number(rev.toFixed(2)),
      total_commission: Number(comm.toFixed(2)),
      total_upstream_cost: Number(cost.toFixed(2)),
      net_profit: Number((rev - comm - cost).toFixed(2)),
    },
  };
}

/** 异常订单换源重试采购（严禁对 upstream_pending 直接重试，防双重采购） */
export async function retryLocalOrderProcurement(
  env: Env,
  orderNo: string,
  specificSourceId: number | undefined,
  originUrl: string
) {
  const db = createDb(env.DB);
  const order = await findOrderByNo(db, orderNo);
  if (!order) throw Errors.notFound('本地订单不存在');
  if (Number(order.productOwnerAgentId || 0) !== 0) {
    throw Errors.forbidden('分站私有商品订单不支持通过主站上游异常队列重试采购');
  }
  if (order.status === 'upstream_pending') {
    throw Errors.conflict(
      '该订单当前处于上游异步处理或超时待查单状态，请先点击「立即查单」确认结果后再决定是否换源重试，避免双重采购扣款'
    );
  }
  if (order.status !== 'fulfillment_failed') throw Errors.validation('仅实际付款且履约失败的订单可重试');
  const activeRefund = await readOrderRefund(env.DB, orderNo);
  if (activeRefund && activeRefund.status !== 'failed') {
    throw Errors.conflict('该订单存在进行中或已完成的退款记录，禁止重新发起上游采购');
  }

  const outcome = await executeUpstreamProcurement(env, {
    localOrderNo: orderNo,
    productId: order.productId,
    specId: order.specId || 'default',
    quantity: Number(order.quantity || 1),
    contactEmail: order.contactEmail || '',
    originUrl,
    purpose: 'manual_retry',
    specificSourceId,
  });

  if (outcome.status === 'delivered') {
    const finalized = await finalizeOrderDeliveryWithCards(env, {
      localOrderNo: orderNo,
      cards: outcome.cards,
      upstreamSourceId: outcome.upstreamSourceId,
      upstreamOrderNo: outcome.upstreamOrderNo,
      upstreamCostTotal: outcome.upstreamCostTotal,
      upstreamOrderRowId: outcome.upstreamOrderRowId,
      originUrl,
    });
    let deliveredByDifferentAttempt = false;
    if (finalized.alreadyDelivered) {
      if (!outcome.replayed) {
        deliveredByDifferentAttempt = true;
      } else {
        const latest = await findOrderByNo(db, orderNo);
        deliveredByDifferentAttempt =
          !latest ||
          latest.upstreamSourceId !== outcome.upstreamSourceId ||
          (Boolean(outcome.upstreamOrderNo) && latest.upstreamOrderNo !== outcome.upstreamOrderNo);
      }
    }
    if (!finalized.ok || deliveredByDifferentAttempt) {
      const orphanMsg = deliveredByDifferentAttempt
        ? `重试采购已获上游卡密但本地订单(${orderNo})已被其他采购尝试或人工补发交付，多余采购凭证已封存至 orphan 待人工核销`
        : `重试采购已获上游卡密但本地订单(${orderNo})交付 CAS 失败（可能已并发退款或已交付），已封存至 orphan 待人工核销`;
      if (outcome.upstreamOrderRowId) {
        await markSucceededUpstreamOrderOrphanRepo(db, outcome.upstreamOrderRowId, orphanMsg);
      }
      void dispatchOpsNotification(env, 'upstream_alert', '【L4 重试采购交付冲突】已封存至 orphan', [
        `本地订单：${orderNo}`,
        `上游采购单 #${outcome.upstreamOrderRowId ?? '-'}（${outcome.upstreamOrderNo || '-'}）`,
        orphanMsg,
      ]);
      throw Errors.conflict('订单状态已变更，请人工核对本次采购');
    }
    return {
      ok: true,
      status: 'delivered',
      upstream_order_no: outcome.upstreamOrderNo,
      cards: outcome.cards,
    };
  }

  if (outcome.status === 'upstream_pending') {
    const movedPending = await updateOrderUpstreamStateRepo(db, orderNo, {
      status: 'upstream_pending',
      upstreamSourceId: outcome.upstreamSourceId,
      upstreamOrderNo: outcome.upstreamOrderNo,
      upstreamCostTotal: outcome.upstreamCostTotal,
      upstreamStatus: 'pending',
      upstreamError: outcome.errorMessage,
    });
    if (!movedPending) {
      void dispatchOpsNotification(
        env,
        'upstream_alert',
        '【L4 重试采购状态漂移告警】订单已变更但在途上游单已创建',
        [
          `本地订单：${orderNo}`,
          `上游采购单 #${outcome.upstreamOrderRowId ?? '-'}（${outcome.upstreamOrderNo || '-'}）`,
          '重试下单异步受理期间本地订单已并发变更（可能已退款或人工补发），请核查在途上游单',
        ]
      );
      throw Errors.conflict('订单状态已变更，在途上游采购单已登记待查单核销');
    }
    return { ok: true, status: 'upstream_pending', message: '已重新下单，等待上游异步出卡或查单确认' };
  }

  await updateOrderUpstreamStateRepo(db, orderNo, {
    status: 'fulfillment_failed',
    upstreamStatus: 'failed',
    upstreamError: outcome.errorMessage,
  });
  throw Errors.conflict(`重试采购失败：${outcome.errorMessage}`);
}

/** 异常订单人工填入卡密补发（校验主站归属、真实凭证、件数与非负成本，并记录不可变审计日志） */
export async function manualFulfillLocalOrder(
  env: Env,
  orderNo: string,
  body: { cards_text?: string; upstream_order_no?: string; upstream_cost?: number },
  originUrl: string,
  actor?: AuditActorContext
) {
  const lines = (body.cards_text || '')
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (lines.length === 0) throw Errors.validation('请填写至少一行交付卡密/凭证');
  if (lines.some((line) => isBuiltInSampleCredential(line))) {
    throw Errors.validation('检测到内置演示样本卡密，请填写有效真实交付凭证');
  }

  const rawCost =
    body.upstream_cost === undefined || body.upstream_cost === null ? 0 : Number(body.upstream_cost);
  if (!Number.isFinite(rawCost) || rawCost < 0 || rawCost > 1_000_000) {
    throw Errors.validation('人工录入采购成本须为 0 至 1,000,000 之间的合法非负数值');
  }
  const upstreamCostTotal = Number(rawCost.toFixed(2));

  const db = createDb(env.DB);
  const existing = await findOrderByNo(db, orderNo);
  if (!existing) throw Errors.notFound('订单不存在');
  if (Number(existing.productOwnerAgentId || 0) !== 0) {
    throw Errors.forbidden('分站私有商品订单不支持通过主站上游异常队列人工补发');
  }
  if (!['paid', 'upstream_pending', 'fulfillment_failed'].includes(existing.status)) {
    throw Errors.conflict('仅允许为已付款、等待交付的订单填写凭证');
  }
  const requiredQty = Math.max(1, Number(existing.quantity || 1));
  if (lines.length < requiredQty) {
    throw Errors.validation(`交付凭证行数（${lines.length}）少于订单购买件数（${requiredQty}）`);
  }
  if (lines.length > requiredQty) {
    throw Errors.validation(`交付凭证行数（${lines.length}）超过订单购买件数（${requiredQty}）`);
  }
  if (new Set(lines).size !== requiredQty) {
    throw Errors.validation('交付凭证包含重复行，每件商品须提供唯一凭证');
  }
  const activeRefund = await readOrderRefund(env.DB, orderNo);
  if (activeRefund && activeRefund.status !== 'failed') {
    throw Errors.conflict('该订单存在进行中或已完成的退款记录，禁止人工补发凭证');
  }

  const res = await finalizeOrderDeliveryWithCards(env, {
    localOrderNo: orderNo,
    cards: lines,
    upstreamSourceId: null,
    upstreamOrderNo: (body.upstream_order_no || '').trim(),
    upstreamCostTotal,
    resetUpstreamAttribution: true,
    originUrl,
  });
  if (!res.ok || res.alreadyDelivered) throw Errors.conflict('订单状态已变更，无法完成人工补发');
  if (actor) {
    await recordAdminAudit(db, actor, {
      action: 'order.upstream_manual_fulfill',
      targetType: 'order',
      targetId: orderNo,
      summary: `异常订单 ${orderNo} 人工录入凭证补发（${existing.status} → delivered，共 ${lines.length} 件）`,
      before: { status: existing.status },
      after: { count: lines.length },
    });
  }
  return { ok: true, status: 'delivered', count: lines.length, mail_status: res.mail_status ?? 'disabled' };
}
