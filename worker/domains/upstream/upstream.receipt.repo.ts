import { and, eq, gt, lte } from 'drizzle-orm';
import { walletEvents } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { walletEventKey } from '../account/wallet-event.repo';

/**
 * 校验并持久化绑定上游 Webhook Nonce 与签名摘要：
 * - 同一 (sourceId, nonce) 携带相同签名重传放行（幂等重试）
 * - 同一 (sourceId, nonce) 被复用于不同签名报文则拒绝（防篡改/重放）
 */
export async function verifyOrBindUpstreamWebhookNonceRepo(
  db: AppDatabase,
  sourceId: number,
  nonce: string,
  signature: string,
  nowSec: number,
  expiresAtSec: number
): Promise<boolean> {
  const eventKey = walletEventKey('upstream-wh-nonce', `${sourceId}:${nonce}`);
  const cleanupStmt = db
    .delete(walletEvents)
    .where(and(eq(walletEvents.eventKey, eventKey), lte(walletEvents.amount, nowSec)));
  const insertStmt = db
    .insert(walletEvents)
    .values({
      eventKey,
      attemptId: signature,
      amount: expiresAtSec,
    })
    .onConflictDoNothing({ target: walletEvents.eventKey });
  const readStmt = db
    .select({ attemptId: walletEvents.attemptId })
    .from(walletEvents)
    .where(eq(walletEvents.eventKey, eventKey))
    .limit(1);
  const [, , rows] = await db.batch([cleanupStmt, insertStmt, readStmt]);
  return rows[0]?.attemptId === signature;
}

/** 查询已验签上游回调回执所绑定的历史采购尝试 ID，阻断旧尝试回执重放污染新重试尝试 */
export async function findBoundUpstreamWebhookReceiptOrderIdRepo(
  db: AppDatabase,
  sourceId: number,
  signature: string,
  nowSec: number
): Promise<number | null> {
  const eventKey = walletEventKey('upstream-wh-receipt', `${sourceId}:${signature}`);
  const [row] = await db
    .select({ attemptId: walletEvents.attemptId })
    .from(walletEvents)
    .where(and(eq(walletEvents.eventKey, eventKey), gt(walletEvents.amount, nowSec)))
    .limit(1);
  if (!row) return null;
  const parsed = Number(row.attemptId);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

/** 原子将已验签上游回调回执绑定至首个命中的采购尝试记录 ID */
export async function bindUpstreamWebhookReceiptOrderRepo(
  db: AppDatabase,
  sourceId: number,
  signature: string,
  upOrderId: number,
  nowSec: number,
  expiresAtSec: number
): Promise<number | null> {
  const eventKey = walletEventKey('upstream-wh-receipt', `${sourceId}:${signature}`);
  const cleanupStmt = db
    .delete(walletEvents)
    .where(and(eq(walletEvents.eventKey, eventKey), lte(walletEvents.amount, nowSec)));
  const insertStmt = db
    .insert(walletEvents)
    .values({
      eventKey,
      attemptId: String(upOrderId),
      amount: expiresAtSec,
    })
    .onConflictDoNothing({ target: walletEvents.eventKey });
  const readStmt = db
    .select({ attemptId: walletEvents.attemptId })
    .from(walletEvents)
    .where(eq(walletEvents.eventKey, eventKey))
    .limit(1);
  const [, , rows] = await db.batch([cleanupStmt, insertStmt, readStmt]);
  const parsed = Number(rows[0]?.attemptId ?? 0);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}
