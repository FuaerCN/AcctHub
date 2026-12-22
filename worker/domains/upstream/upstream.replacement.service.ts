import { normalizeBundleItems } from '@shared/domain/commerce-modes';
import { resolveOrderWarrantySnapshot } from '@shared/index';
import type { Env } from '../../env';
import { type AuditActorContext, recordAdminAudit } from '../../infra/audit';

import { encryptSecret } from '../../infra/crypto';
import { createDb } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { dispatchOpsNotification } from '../../infra/notify';
import {
  ACTIVE_TICKET_STATUSES_LIST,
  archiveCompletedTicketReplacementLockRepo,
} from '../account/ticket-guards.repo';
import { getCandidateBindingsForSpec } from './upstream.fulfillment.service';
import { hasCompleteUpstreamUnits, placeUpstreamOrder } from './upstream.order.adapter';
import {
  findConflictingUpstreamOrderNoRepo,
  findOrderWithProductWarrantyRepo,
  findUpstreamOrderByIdRepo,
  isUpstreamOnlySpecRepo,
  updateUpstreamOrderRepo,
} from './upstream.orders.repo';
import { findSupportTicketByIdRepo } from './upstream.recovery.repo';
import {
  claimReplacementOrderRepo,
  countReplacementAttemptsByTicketRepo,
  detachFailedReplacementTicketLockRepo,
  failStaleLocalReplacementOrderRepo,
  hasActiveOrderRefundRepo,
  orphanReplacementRepo,
  parseRecordedLocalReplacementCardIds,
  releaseLocalReplacementCardsRepo,
  sumActiveReplacementQuantityByOrderRepo,
} from './upstream.replacement.repo';
import {
  decryptReplacementCards,
  deliverReplacementPurchase,
  getCompletedReplacementMailStatus,
  getReplacement,
  hasConfirmedPayment,
  hasReplacementCardsForDeliveryOrQuarantine,
  isOriginalDelivery,
  sendReplacementMail,
  toReplacementReceipt,
} from './upstream.replacement-delivery.service';
import { fallbackReplaceFromLocalStock } from './upstream.replacement-local.service';

export { deliverReplacementPurchase, getCompletedReplacementMailStatus, sendReplacementMail };

export async function procureAfterSaleReplacementForTicket(
  env: Env,
  params: {
    ticketId: number;
    quantity?: number;
    specificSourceId?: number;
    note?: string;
    originUrl: string;
    actor?: AuditActorContext;
  }
) {
  if (
    params.specificSourceId !== undefined &&
    (!Number.isSafeInteger(params.specificSourceId) || params.specificSourceId < 1)
  ) {
    throw Errors.validation('指定的换新上游货源编号无效');
  }

  const db = createDb(env.DB);
  const initialTicket = await findSupportTicketByIdRepo(db, params.ticketId);
  if (!initialTicket) throw Errors.notFound('工单不存在');

  const existing = await getReplacement(env, initialTicket.id);
  const ticket = (await findSupportTicketByIdRepo(db, params.ticketId)) ?? initialTicket;
  const isTicketActive = (ACTIVE_TICKET_STATUSES_LIST as readonly string[]).includes(ticket.status);

  if (existing) {
    if (existing.status === 'failed') {
      await detachFailedReplacementTicketLockRepo(db, ticket.id, existing.id);
    } else if (existing.status === 'pending' || existing.status === 'timeout_unknown') {
      if (existing.sourceId === 0 && (!existing.cardsJson || existing.cardsJson === '[]')) {
        const reclaimed = await failStaleLocalReplacementOrderRepo(
          db,
          existing.id,
          '本地卡密库兜底换新超时中断，已自动回退解锁工单'
        );
        if (reclaimed) {
          const recordedCardIds = Array.from(
            new Set([
              ...parseRecordedLocalReplacementCardIds(reclaimed.rawResponseJson),
              ...parseRecordedLocalReplacementCardIds(existing.rawResponseJson),
            ])
          );
          if (recordedCardIds.length > 0 && existing.replacementOrderNo) {
            await releaseLocalReplacementCardsRepo(db, recordedCardIds, existing.replacementOrderNo);
          }
        } else {
          return toReplacementReceipt(existing, []);
        }
      } else if (existing.sourceId !== 0 && existing.cardsJson && existing.cardsJson !== '[]') {
        const savedCards = await decryptReplacementCards(env, existing);
        if (hasReplacementCardsForDeliveryOrQuarantine(savedCards, existing.quantity, existing.sourceId)) {
          await deliverReplacementPurchase(
            env,
            existing,
            savedCards,
            existing.upstreamOrderNo || '',
            Number(existing.upstreamCost || 0),
            params.originUrl
          );
          const healed = (await findUpstreamOrderByIdRepo(db, existing.id)) ?? existing;
          if (params.actor && healed.status === 'succeeded') {
            await recordAdminAudit(db, params.actor, {
              action: 'ticket.after_sale_replace',
              targetType: 'ticket',
              targetId: ticket.ticketNo || String(ticket.id),
              summary: `工单 ${ticket.ticketNo} 关联订单 ${existing.replacementOrderNo || ticket.orderNo} 待落盘换新凭证自愈交付 ${existing.quantity} 件`,
              before: { ticket_status: ticket.status },
              after: {
                source: existing.sourceName,
                quantity: existing.quantity,
                upstream_order_no: existing.upstreamOrderNo,
                cost: existing.upstreamCost,
              },
            });
          }
          return toReplacementReceipt(healed, healed.status === 'succeeded' ? savedCards : []);
        }
        return toReplacementReceipt(existing, []);
      } else {
        return toReplacementReceipt(existing, []);
      }
    } else if (existing.status === 'succeeded' && !isTicketActive) {
      const existingCards = await decryptReplacementCards(env, existing);
      return toReplacementReceipt(existing, existingCards);
    } else if (existing.status !== 'succeeded') {
      return toReplacementReceipt(existing, []);
    }
  }

  const foundOrder = ticket.orderNo ? await findOrderWithProductWarrantyRepo(db, ticket.orderNo) : null;
  const order = foundOrder?.order ?? null;
  if (!isOriginalDelivery(order, ticket) || !(await hasConfirmedPayment(db, order))) {
    throw Errors.validation('仅支持已付款且完成交付的关联原订单换新');
  }
  if (Number(order.productOwnerAgentId || 0) !== 0) {
    throw Errors.forbidden('分站私有商品订单仅支持所属分站人工售后，不可调用主站上游货源换新');
  }
  if (await hasActiveOrderRefundRepo(db, order.orderNo)) {
    throw Errors.conflict('该订单存在进行中或已完成的退款记录，禁止发起售后换新采购');
  }

  const warranty = resolveOrderWarrantySnapshot({
    orderWarrantyType: order.warrantyType,
    orderWarrantyDays: order.warrantyDays,
    orderWarrantySummary: order.warrantySummary,
    orderCreatedAt: order.createdAt,
    orderDeliveredAt: order.deliveredAt,
    prodWarrantyType: foundOrder?.prodWarrantyType,
    prodWarrantyDays: foundOrder?.prodWarrantyDays,
    prodWarrantySummary: foundOrder?.prodWarrantySummary,
  });
  if (
    !isTicketActive ||
    ticket.category !== 'after_sale' ||
    warranty.warranty_type === 'none' ||
    !warranty.in_warranty
  ) {
    throw Errors.validation(
      warranty.status === 'expired' ? '该订单已过质保期，不具备自动换新资格' : '该工单或原订单不具备换新资格'
    );
  }

  if (normalizeBundleItems(foundOrder?.prodBundleItemsJson).length > 0) {
    throw Errors.validation('组合套餐商品包含多子品凭证，请通过工单回复定向补发对应子品凭证');
  }
  if (foundOrder?.prodStockMode === 'seats') {
    throw Errors.validation('拼车席位商品不支持单卡密自动换新，请在工单内人工协助席位重置');
  }

  const quantity = params.quantity === undefined ? 1 : params.quantity;
  if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > order.quantity) {
    throw Errors.validation(`单次换新数量须为 1 至 ${order.quantity} 的整数`);
  }
  const alreadyReplaced = await sumActiveReplacementQuantityByOrderRepo(db, order.orderNo);
  if (alreadyReplaced + quantity > order.quantity) {
    throw Errors.conflict(
      `该订单累计换新数量已达上限（最多 ${order.quantity} 件，已受理 ${alreadyReplaced} 件）`
    );
  }

  const note = params.note?.trim().slice(0, 3000) || null;
  const specId = order.specId || 'default';
  const candidates = await getCandidateBindingsForSpec(env, order.productId, specId, quantity, {
    specificSourceId: params.specificSourceId,
  });
  const upstreamOnly = await isUpstreamOnlySpecRepo(db, order.productId, specId);
  const canFallbackLocalCards =
    params.specificSourceId === undefined &&
    !upstreamOnly &&
    (foundOrder?.prodStockMode || 'cards') === 'cards';

  if (candidates.length === 0 && !canFallbackLocalCards) {
    throw Errors.conflict('原规格暂时没有可换新的货源');
  }

  if (existing?.status === 'succeeded' && isTicketActive) {
    await archiveCompletedTicketReplacementLockRepo(db, ticket.id, existing.id);
  }

  const upstreamErrors: string[] = [];
  const baseOpNo = `${order.orderNo}-RP-${ticket.id}`;

  for (const candidate of candidates) {
    const prevAttempts = await countReplacementAttemptsByTicketRepo(db, order.orderNo, ticket.id);
    const attemptNo = prevAttempts + 1;
    const outTradeNo = attemptNo === 1 ? baseOpNo : `${baseOpNo}-A${attemptNo}`;
    const assetCost = Number((candidate.cached_cost * quantity).toFixed(2));

    const row = await claimReplacementOrderRepo(
      db,
      {
        localOrderNo: baseOpNo,
        attemptNo,
        idempotencyOutTradeNo: outTradeNo,
        sourceId: candidate.source_id,
        sourceName: candidate.source.name,
        bindingId: candidate.binding_id,
        productId: order.productId,
        specId,
        upstreamItemId: candidate.upstream_item_id,
        upstreamSpecId: candidate.upstream_spec_id,
        quantity,
        upstreamCost: assetCost,
        purpose: 'after_sale_replace',
        status: 'pending',
        replacementTicketId: ticket.id,
        replacementOrderNo: order.orderNo,
        replacementNote: note,
      },
      order.quantity
    );
    if (!row) {
      const accepted = await getReplacement(env, ticket.id);
      if (accepted && accepted.status !== 'failed') {
        const replayCards =
          accepted.status === 'succeeded' ? await decryptReplacementCards(env, accepted) : [];
        return toReplacementReceipt(accepted, replayCards);
      }
      if (await hasActiveOrderRefundRepo(db, order.orderNo)) {
        throw Errors.conflict('该订单存在进行中或已完成的退款记录，禁止发起售后换新采购');
      }
      const latestTicket = await findSupportTicketByIdRepo(db, ticket.id);
      if (
        !latestTicket ||
        !(ACTIVE_TICKET_STATUSES_LIST as readonly string[]).includes(latestTicket.status)
      ) {
        throw Errors.conflict('该工单已结单或已关闭，已中止售后换新采购');
      }
      const latestReplaced = await sumActiveReplacementQuantityByOrderRepo(db, order.orderNo);
      if (latestReplaced + quantity > order.quantity) {
        throw Errors.conflict(
          `该订单累计换新数量已达上限（最多 ${order.quantity} 件，已受理 ${latestReplaced} 件）`
        );
      }
      throw Errors.conflict('换新采购锁定失败，请核对原工单');
    }

    const result = await placeUpstreamOrder(env, candidate.source, {
      upstreamItemId: row.upstreamItemId,
      upstreamSpecId: row.upstreamSpecId,
      quantity,
      outTradeNo,
      contactEmail: order.contactEmail,
      webhookUrl: `${params.originUrl.replace(/\/$/, '')}/api/webhooks/upstream/${candidate.source_id}`,
      unitCostHint: candidate.cached_cost,
    }).catch(() => ({
      status: 'timeout_unknown' as const,
      upstreamOrderNo: '',
      cards: [],
      actualCost: assetCost,
      errorMessage: '供应商是否受理尚待确认',
    }));

    const normalizedUpOrderNo = (result.upstreamOrderNo || '').trim();
    const echoedOutTradeNo = 'echoedOutTradeNo' in result ? (result.echoedOutTradeNo || '').trim() : '';
    if (candidate.source.adapter_type !== 'mock_sandbox') {
      const mismatchOutTrade = Boolean(echoedOutTradeNo && echoedOutTradeNo !== outTradeNo);
      const conflictRow =
        !mismatchOutTrade && normalizedUpOrderNo
          ? await findConflictingUpstreamOrderNoRepo(db, candidate.source_id, normalizedUpOrderNo, row.id)
          : null;
      if (mismatchOutTrade || conflictRow) {
        const conflictMsg = mismatchOutTrade
          ? `上游换新返回商户单号（${echoedOutTradeNo}）与本次换新幂等单号（${outTradeNo}）不一致，已拦截交付并封存至 orphan 待人工核查`
          : `上游换新返回单号（${normalizedUpOrderNo}）已被同源其他采购记录占用，已拦截交付并封存至 orphan 待人工核查`;
        const sealedConflict =
          result.cards.length > 0
            ? await encryptSecret(env, JSON.stringify(result.cards), `upstream-cards:${row.id}`)
            : '[]';
        await orphanReplacementRepo(db, row.id, {
          upstreamOrderNo: '',
          upstreamCost: result.actualCost,
          cardsJson: sealedConflict,
          errorMessage: conflictMsg,
        });
        void dispatchOpsNotification(env, 'upstream_alert', '【售后换新单号冲突拦截】已封存至 orphan', [
          `工单 #${ticket.ticketNo} / 原订单 ${order.orderNo}`,
          `上游采购单 #${row.id}（${mismatchOutTrade ? `错配商户单号 ${echoedOutTradeNo}` : `冲突上游单号 ${normalizedUpOrderNo}`}）`,
          conflictMsg,
        ]);
        const orphanRow = (await findUpstreamOrderByIdRepo(db, row.id)) ?? { ...row, status: 'orphan' };
        return toReplacementReceipt(orphanRow, []);
      }
    }

    const hasSyncDupQuarantine =
      result.status !== 'failed' &&
      !hasCompleteUpstreamUnits(result.cards, quantity) &&
      hasReplacementCardsForDeliveryOrQuarantine(result.cards, quantity, candidate.source_id);
    if (
      (result.status === 'succeeded' && hasCompleteUpstreamUnits(result.cards, quantity)) ||
      hasSyncDupQuarantine
    ) {
      await deliverReplacementPurchase(
        env,
        row,
        result.cards,
        result.upstreamOrderNo,
        result.actualCost,
        params.originUrl
      );
      const receipt = (await findUpstreamOrderByIdRepo(db, row.id)) ?? row;
      if (params.actor && receipt.status === 'succeeded') {
        await recordAdminAudit(db, params.actor, {
          action: 'ticket.after_sale_replace',
          targetType: 'ticket',
          targetId: ticket.ticketNo || String(ticket.id),
          summary: `工单 ${ticket.ticketNo} 关联订单 ${order.orderNo} 通过上游 ${candidate.source.name} 自动质保换卡 ${quantity} 件`,
          before: { ticket_status: ticket.status },
          after: {
            source: candidate.source.name,
            quantity,
            upstream_order_no: result.upstreamOrderNo,
            cost: result.actualCost,
          },
        });
      }
      return toReplacementReceipt(receipt, receipt.status === 'succeeded' ? result.cards : []);
    }

    if (result.status !== 'failed') {
      const updated = await updateUpstreamOrderRepo(env, row.id, {
        status: result.status === 'succeeded' ? 'pending' : result.status,
        upstreamOrderNo: result.upstreamOrderNo,
        errorMessage: result.errorMessage,
      });
      const receipt =
        (updated ? await getReplacement(env, ticket.id) : await findUpstreamOrderByIdRepo(db, row.id)) ?? row;
      const replayCards = receipt.status === 'succeeded' ? await decryptReplacementCards(env, receipt) : [];
      return toReplacementReceipt(receipt, replayCards);
    }

    const failMsg = result.errorMessage || '上游返回库存不足或下单失败';
    const markedFailed = await updateUpstreamOrderRepo(env, row.id, {
      status: 'failed',
      upstreamOrderNo: result.upstreamOrderNo,
      errorMessage: failMsg,
    });
    if (!markedFailed) {
      const latestRow =
        (await findUpstreamOrderByIdRepo(db, row.id)) ?? (await getReplacement(env, ticket.id));
      if (latestRow && latestRow.status !== 'failed') {
        const replayCards =
          latestRow.status === 'succeeded' ? await decryptReplacementCards(env, latestRow) : [];
        return toReplacementReceipt(latestRow, replayCards);
      }
    }
    await detachFailedReplacementTicketLockRepo(db, ticket.id, row.id);
    upstreamErrors.push(`[${candidate.source.name}] ${failMsg}`);
  }

  let localShortageDetail = '';
  if (canFallbackLocalCards) {
    const localReplaced = await fallbackReplaceFromLocalStock(env, db, {
      order,
      ticket,
      quantity,
      note,
      originUrl: params.originUrl,
      upstreamErrors,
    });
    if (localReplaced.kind === 'delivered') {
      if (params.actor && localReplaced.receiptRow.status === 'succeeded') {
        await recordAdminAudit(db, params.actor, {
          action: 'ticket.after_sale_replace',
          targetType: 'ticket',
          targetId: ticket.ticketNo || String(ticket.id),
          summary: `工单 ${ticket.ticketNo} 关联订单 ${order.orderNo} 上游无货自动回退主站本地卡密库换新 ${quantity} 件`,
          before: { ticket_status: ticket.status },
          after: { source: 'local_cards_fallback', quantity, cost: 0 },
        });
      }
      return toReplacementReceipt(
        localReplaced.receiptRow,
        localReplaced.receiptRow.status === 'succeeded' ? localReplaced.cards : []
      );
    }

    if (localReplaced.kind === 'insufficient_local') {
      localShortageDetail = `本地可用免加价非循环卡密不足（仅剩 ${localReplaced.available} 件，需 ${quantity} 件）`;
    } else {
      const accepted = await getReplacement(env, ticket.id);
      if (accepted && accepted.status !== 'failed') {
        const replayCards =
          accepted.status === 'succeeded' ? await decryptReplacementCards(env, accepted) : [];
        return toReplacementReceipt(accepted, replayCards);
      }
      if (await hasActiveOrderRefundRepo(db, order.orderNo)) {
        throw Errors.conflict('该订单存在进行中或已完成的退款记录，禁止发起售后换新采购');
      }
      const latestTicket = await findSupportTicketByIdRepo(db, ticket.id);
      if (
        !latestTicket ||
        !(ACTIVE_TICKET_STATUSES_LIST as readonly string[]).includes(latestTicket.status)
      ) {
        throw Errors.conflict('该工单已结单或已关闭，已中止售后换新采购');
      }
      const latestReplaced = await sumActiveReplacementQuantityByOrderRepo(db, order.orderNo);
      if (latestReplaced + quantity > order.quantity) {
        throw Errors.conflict(
          `该订单累计换新数量已达上限（最多 ${order.quantity} 件，已受理 ${latestReplaced} 件）`
        );
      }
      throw Errors.conflict('换新采购锁定失败，请核对原工单');
    }
  }

  if (upstreamErrors.length > 0) {
    const details = localShortageDetail ? [...upstreamErrors, localShortageDetail] : upstreamErrors;
    throw Errors.conflict(
      canFallbackLocalCards
        ? `上游与本地兜底卡密均已耗尽：${details.join('；')}`
        : `上游换新采购失败：${details.join('；')}`
    );
  }
  if (localShortageDetail) {
    throw Errors.conflict(localShortageDetail);
  }
  throw Errors.conflict('原规格暂时没有可换新的货源');
}
