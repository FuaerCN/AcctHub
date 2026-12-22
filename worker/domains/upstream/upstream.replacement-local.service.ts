import type { OrderRow } from '../../db/schema/index';
import type { Env } from '../../env';
import {
  containsBuiltInSampleCredential,
  INVENTORY_CREDENTIAL_SCOPE,
  readDeliveryPayload,
  readStoredCredential,
} from '../../infra/credential-storage';
import type { AppDatabase } from '../../infra/db';
import { Errors } from '../../infra/errors';
import { bumpEdgeCacheVersion } from '../../infra/security';
import { findUpstreamOrderByIdRepo } from './upstream.orders.repo';
import {
  abortLocalReplacementAndReleaseCardsRepo,
  claimLocalReplacementCardAtomicRepo,
  claimReplacementOrderRepo,
  countReplacementAttemptsByTicketRepo,
  listCandidateLocalReplacementCardsRepo,
  recordClaimedLocalReplacementCardsRepo,
} from './upstream.replacement.repo';
import {
  deliverReplacementPurchase,
  type ReplacementPurchaseRow,
  type ReplacementSupportTicket,
} from './upstream.replacement-delivery.service';

export type LocalFallbackOutcome =
  | { kind: 'delivered'; receiptRow: ReplacementPurchaseRow; cards: string[] }
  | { kind: 'insufficient_local'; available: number }
  | { kind: 'lock_conflict' };

/** 上游无可用库存或全部上游尝试明确失败时，从主站本地免加价非循环卡密库原子认领兜底换新 */
export async function fallbackReplaceFromLocalStock(
  env: Env,
  db: AppDatabase,
  params: {
    order: OrderRow;
    ticket: ReplacementSupportTicket;
    quantity: number;
    note: string | null;
    originUrl: string;
    upstreamErrors: string[];
  }
): Promise<LocalFallbackOutcome> {
  const { order, ticket, quantity, note, originUrl, upstreamErrors } = params;
  const currentPlain = await readDeliveryPayload(env, order.orderNo, order.deliveredPayload);
  const existingLines = new Set(
    currentPlain
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => Boolean(s) && s !== '--- 售后换新补发 ---')
  );
  const scanLimit = Math.max(quantity + Number(order.quantity || 1) + 16, quantity * 4);
  const candidateRows = await listCandidateLocalReplacementCardsRepo(
    db,
    order.productId,
    order.specId || 'default',
    scanLimit
  );

  const eligibleCandidates: Array<{ id: number; plaintext: string }> = [];
  const seenPlaintexts = new Set(existingLines);
  for (const cand of candidateRows) {
    const plaintext = (
      await readStoredCredential(env, cand.cardContent, INVENTORY_CREDENTIAL_SCOPE).catch(() => '')
    ).trim();
    const cardLines = plaintext
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    if (
      !plaintext ||
      containsBuiltInSampleCredential(plaintext) ||
      seenPlaintexts.has(plaintext) ||
      cardLines.some((line) => seenPlaintexts.has(line))
    ) {
      continue;
    }
    seenPlaintexts.add(plaintext);
    for (const line of cardLines) seenPlaintexts.add(line);
    eligibleCandidates.push({ id: cand.id, plaintext });
  }
  if (eligibleCandidates.length < quantity) {
    return { kind: 'insufficient_local', available: eligibleCandidates.length };
  }

  const prevAttempts = await countReplacementAttemptsByTicketRepo(db, order.orderNo, ticket.id);
  const attemptNo = prevAttempts + 1;
  const baseOpNo = `${order.orderNo}-RP-${ticket.id}`;
  const outTradeNo = attemptNo === 1 ? baseOpNo : `${baseOpNo}-A${attemptNo}`;

  const row = await claimReplacementOrderRepo(
    db,
    {
      localOrderNo: baseOpNo,
      attemptNo,
      idempotencyOutTradeNo: outTradeNo,
      sourceId: 0,
      sourceName: '本地卡密库兜底',
      bindingId: null,
      productId: order.productId,
      specId: order.specId || 'default',
      upstreamItemId: '',
      upstreamSpecId: '',
      quantity,
      upstreamCost: 0,
      purpose: 'after_sale_replace',
      status: 'pending',
      replacementTicketId: ticket.id,
      replacementOrderNo: order.orderNo,
      replacementNote: note,
    },
    order.quantity
  );
  if (!row) return { kind: 'lock_conflict' };

  const claimed: Array<{ id: number; plaintext: string }> = [];
  const claimedIds: number[] = [];
  let cards: string[] = [];
  let rowWithRecordedIds: ReplacementPurchaseRow = row;
  try {
    for (const cand of eligibleCandidates) {
      if (claimed.length >= quantity) break;
      const won = await claimLocalReplacementCardAtomicRepo(db, cand.id, order.orderNo, row.id);
      if (won) {
        claimed.push(cand);
        claimedIds.push(cand.id);
        await recordClaimedLocalReplacementCardsRepo(db, row.id, claimedIds);
      }
    }

    if (claimed.length < quantity) {
      const failReason = [
        ...upstreamErrors,
        `本地可用免加价非循环卡密不足（仅剩 ${claimed.length} 件，需 ${quantity} 件）`,
      ].join('；');
      await abortLocalReplacementAndReleaseCardsRepo(db, row, failReason, claimedIds);
      return { kind: 'insufficient_local', available: claimed.length };
    }

    cards = claimed.map((c) => c.plaintext);
    rowWithRecordedIds = {
      ...row,
      rawResponseJson: JSON.stringify({ local_card_ids: claimedIds }),
    };
    const outcome = await deliverReplacementPurchase(
      env,
      rowWithRecordedIds,
      cards,
      `LOCAL-RP-${ticket.id}-A${attemptNo}`,
      0,
      originUrl
    );
    if (outcome !== 'succeeded') {
      await abortLocalReplacementAndReleaseCardsRepo(
        db,
        rowWithRecordedIds,
        '原订单或工单状态已并发变更，本地换新卡密已安全回库',
        claimedIds
      );
      throw Errors.conflict('原订单或工单状态已并发变更，本地换新卡密已安全回库');
    }
  } catch (err) {
    await abortLocalReplacementAndReleaseCardsRepo(
      db,
      rowWithRecordedIds,
      '本地兜底换新异常中止，已安全回库',
      claimedIds
    ).catch(() => undefined);
    throw err;
  }
  bumpEdgeCacheVersion({ scope: 'catalog' });
  const receiptRow = (await findUpstreamOrderByIdRepo(db, row.id)) ?? rowWithRecordedIds;
  return { kind: 'delivered', receiptRow, cards };
}
