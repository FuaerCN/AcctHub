import { and, asc, eq, inArray, lte, sql } from 'drizzle-orm';
import { productCards, upstreamOrders } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { notLockedByActiveSelectableOrderSql } from '../commerce/commerce.repo';

const pending = inArray(upstreamOrders.status, ['pending', 'timeout_unknown']);

/** 查询主站本地免加价非循环可用卡密候选列表（严格隔离加价靓号卡与在途预选软锁） */
export async function listCandidateLocalReplacementCardsRepo(
  db: AppDatabase,
  productId: number,
  specId: string,
  limit: number
): Promise<Array<{ id: number; cardContent: string }>> {
  return db
    .select({ id: productCards.id, cardContent: productCards.cardContent })
    .from(productCards)
    .where(
      and(
        eq(productCards.ownerAgentId, 0),
        eq(productCards.productId, productId),
        eq(productCards.specId, specId),
        eq(productCards.status, 'available'),
        eq(productCards.isLoop, 0),
        lte(productCards.selectFee, 0),
        notLockedByActiveSelectableOrderSql(db)
      )
    )
    .orderBy(sql`CASE WHEN trim(${productCards.publicLabel}) = '' THEN 0 ELSE 1 END`, asc(productCards.id))
    .limit(limit);
}

/** CAS 原子认领单张主站本地免加价非循环换新卡密并绑定至原订单号，同时校验所属换新记录仍在途 */
export async function claimLocalReplacementCardAtomicRepo(
  db: AppDatabase,
  cardId: number,
  orderNo: string,
  purchaseId: number
): Promise<boolean> {
  const updated = await db
    .update(productCards)
    .set({
      status: 'sold',
      orderNo,
      soldAt: sql`datetime('now')`,
    })
    .where(
      and(
        eq(productCards.id, cardId),
        eq(productCards.ownerAgentId, 0),
        eq(productCards.status, 'available'),
        eq(productCards.isLoop, 0),
        lte(productCards.selectFee, 0),
        notLockedByActiveSelectableOrderSql(db),
        sql`EXISTS (
          SELECT 1 FROM upstream_orders u
          WHERE u.id = ${purchaseId}
            AND u.source_id = 0
            AND u.purpose = 'after_sale_replace'
            AND u.status IN ('pending', 'timeout_unknown')
            AND u.product_id = ${productCards.productId}
            AND u.spec_id = ${productCards.specId}
        )`,
        sql`NOT EXISTS (
          SELECT 1 FROM order_refunds r
          WHERE r.order_no = ${orderNo}
            AND r.status <> 'failed'
        )`
      )
    )
    .returning({ id: productCards.id });
  return updated.length === 1;
}

/** 清理超过 60 秒仍未写入卡密的本地卡密库兜底中断记录，原子解锁工单槽位并返回最新已认领卡密记录 */
export async function failStaleLocalReplacementOrderRepo(
  db: AppDatabase,
  purchaseId: number,
  errorMessage: string
): Promise<{ id: number; rawResponseJson: string | null } | null> {
  const [updated] = await db
    .update(upstreamOrders)
    .set({
      status: 'failed',
      replacementTicketId: null,
      errorMessage,
      updatedAt: sql`datetime('now')`,
    })
    .where(
      and(
        eq(upstreamOrders.id, purchaseId),
        eq(upstreamOrders.sourceId, 0),
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        pending,
        eq(upstreamOrders.cardsJson, '[]'),
        sql`${upstreamOrders.updatedAt} <= datetime('now', '-60 seconds')`
      )
    )
    .returning({ id: upstreamOrders.id, rawResponseJson: upstreamOrders.rawResponseJson });
  return updated ?? null;
}

/** 回滚本轮换新认领但未完成交付的本地卡密（严格限定本次认领 ID 集合，保持原单历史已售卡密不动） */
export async function releaseLocalReplacementCardsRepo(
  db: AppDatabase,
  cardIds: number[],
  orderNo: string
): Promise<void> {
  if (cardIds.length === 0 || !orderNo) return;
  await db
    .update(productCards)
    .set({ status: 'available', orderNo: null, soldAt: null })
    .where(
      and(
        inArray(productCards.id, cardIds),
        eq(productCards.orderNo, orderNo),
        eq(productCards.status, 'sold')
      )
    );
}

/** 持久化本地卡密库兜底（sourceId = 0）已认领的卡密 ID 列表，供异常中止或超时崩溃恢复时精准回库 */
export async function recordClaimedLocalReplacementCardsRepo(
  db: AppDatabase,
  purchaseId: number,
  cardIds: number[]
): Promise<void> {
  await db
    .update(upstreamOrders)
    .set({
      rawResponseJson: JSON.stringify({ local_card_ids: cardIds }),
      updatedAt: sql`datetime('now')`,
    })
    .where(and(eq(upstreamOrders.id, purchaseId), eq(upstreamOrders.sourceId, 0), pending));
}

/** 从本地兜底换新记录的 rawResponseJson 解析本次已认领的本地卡密 ID 集合 */
export function parseRecordedLocalReplacementCardIds(rawResponseJson?: string | null): number[] {
  if (!rawResponseJson) return [];
  try {
    const parsed = JSON.parse(rawResponseJson) as { local_card_ids?: unknown };
    if (!Array.isArray(parsed.local_card_ids)) return [];
    return parsed.local_card_ids.filter(
      (id): id is number => typeof id === 'number' && Number.isSafeInteger(id) && id > 0
    );
  } catch {
    return [];
  }
}

/** 中止本地兜底换新（sourceId = 0）：先 CAS 锁定非终态记录为 failed 并解除工单锁，仅在抢占成功后释放本次认领卡密，避免并发已交付卡密回库双卖 */
export async function abortLocalReplacementAndReleaseCardsRepo(
  db: AppDatabase,
  row: {
    id: number;
    replacementOrderNo: string | null;
    rawResponseJson?: string | null;
  },
  errorMessage: string,
  explicitCardIds?: number[]
): Promise<boolean> {
  const [aborted] = await db
    .update(upstreamOrders)
    .set({
      status: 'failed',
      cardsJson: '[]',
      replacementTicketId: null,
      errorMessage,
      updatedAt: sql`datetime('now')`,
    })
    .where(
      and(
        eq(upstreamOrders.id, row.id),
        eq(upstreamOrders.sourceId, 0),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])
      )
    )
    .returning({ id: upstreamOrders.id, rawResponseJson: upstreamOrders.rawResponseJson });
  if (!aborted) return false;
  const latestRecordedIds = parseRecordedLocalReplacementCardIds(aborted.rawResponseJson);
  const snapshotRecordedIds = parseRecordedLocalReplacementCardIds(row.rawResponseJson);
  const allIds = Array.from(
    new Set([...latestRecordedIds, ...snapshotRecordedIds, ...(explicitCardIds ?? [])])
  );
  if (allIds.length > 0 && row.replacementOrderNo) {
    await releaseLocalReplacementCardsRepo(db, allIds, row.replacementOrderNo);
  }
  return true;
}
