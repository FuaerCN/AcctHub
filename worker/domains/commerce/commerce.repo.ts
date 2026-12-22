import { and, asc, eq, gt, inArray, isNotNull, ne, notExists, or, type SQL, sql } from 'drizzle-orm';
import {
  orders,
  paymentIntents,
  productCards,
  products,
  upstreamOrders,
  walletEvents,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export * from './bundle-claims.repo';

/**
 * 构建“非循环卡密未被其他活跃在途订单软锁定”的 SQL 守卫：
 * - 循环卡密（is_loop = 1）允许多人并发选中与复发，不会被软锁拦截；
 * - 异步支付单与即时风控待审单在 pending_payment（支付意图未过期）、processing、risk_review、awaiting_agent_funding 期间对其他买家不可见且不可被盲盒、并发买单或售后换卡抢走。
 */
export function notLockedByActiveSelectableOrderSql(db: AppDatabase, excludeOrderNo?: string): SQL {
  const activeIntent = db
    .select({ id: paymentIntents.id })
    .from(paymentIntents)
    .innerJoin(orders, eq(orders.orderNo, paymentIntents.bizRef))
    .where(
      and(
        eq(paymentIntents.bizType, 'order'),
        gt(sql`CAST((${paymentIntents.payloadJson} ->> '$.fulfillment.selectedCardId') AS INTEGER)`, 0),
        sql`CAST((${paymentIntents.payloadJson} ->> '$.fulfillment.selectedCardId') AS INTEGER) = ${productCards.id}`,
        excludeOrderNo ? ne(orders.orderNo, excludeOrderNo) : undefined,
        or(
          inArray(orders.status, ['processing', 'risk_review', 'awaiting_agent_funding']),
          and(
            eq(orders.status, 'pending_payment'),
            or(
              eq(paymentIntents.status, 'paid'),
              and(
                eq(paymentIntents.status, 'pending'),
                sql`datetime(${paymentIntents.expiresAt}) > datetime('now')`
              )
            )
          )
        )
      )
    );
  const activeInstantRiskSelection = db
    .select({ key: walletEvents.eventKey })
    .from(orders)
    .innerJoin(
      walletEvents,
      eq(walletEvents.eventKey, sql`json_array('balance-order-risk-selected-card', ${orders.orderNo})`)
    )
    .where(
      and(
        eq(orders.productId, productCards.productId),
        inArray(orders.status, ['risk_review', 'processing']),
        excludeOrderNo ? ne(orders.orderNo, excludeOrderNo) : undefined,
        gt(walletEvents.amount, 0),
        sql`CAST(${walletEvents.amount} AS INTEGER) = ${productCards.id}`
      )
    );
  return sql`(${productCards.isLoop} = 1 OR (${notExists(activeIntent)} AND ${notExists(activeInstantRiskSelection)}))`;
}

/** 批量查询组合套餐子商品基础信息（自动去重并按 <= 50 分片，适配 Cloudflare D1 100 绑定参数硬上限） */
export async function findBundleProductsByIdsRepo(db: AppDatabase, productIds: number[]) {
  const uniqueIds = Array.from(new Set(productIds.filter((id) => Number.isSafeInteger(id) && id > 0)));
  if (uniqueIds.length === 0) return [];
  const CHUNK_SIZE = 50;
  const rows: Array<{
    id: number;
    title: string;
    ownerAgentId: number;
    isActive: number;
    stockMode: string;
    deliveryType: string;
    manualStock: number;
    seatTotal: number;
    seatUsed: number;
    bundleItemsJson: string;
    costPrice: number | null;
    upstreamCost: number | null;
    specsJson: string;
  }> = [];
  for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
    const part = await db
      .select({
        id: products.id,
        title: products.title,
        ownerAgentId: products.ownerAgentId,
        isActive: products.isActive,
        stockMode: products.stockMode,
        deliveryType: products.deliveryType,
        manualStock: products.manualStock,
        seatTotal: products.seatTotal,
        seatUsed: products.seatUsed,
        bundleItemsJson: products.bundleItemsJson,
        costPrice: products.costPrice,
        upstreamCost: products.upstreamCost,
        specsJson: products.specsJson,
      })
      .from(products)
      .where(inArray(products.id, chunk));
    rows.push(...part);
  }
  return rows;
}

/** 查询前台可预选卡密公开标签列表（严禁返回卡密内容，自动剔除活跃在途订单软锁的非循环卡密） */
export async function listPublicSelectableCardsRepo(
  db: AppDatabase,
  productId: number,
  ownerAgentId: number,
  specId = ''
) {
  const conds: SQL[] = [
    eq(productCards.productId, productId),
    eq(productCards.ownerAgentId, ownerAgentId),
    eq(productCards.status, 'available'),
    sql`trim(${productCards.publicLabel}) <> ''`,
    notLockedByActiveSelectableOrderSql(db),
  ];
  if (specId.trim()) {
    conds.push(eq(productCards.specId, specId.trim()));
  }
  return db
    .select({
      id: productCards.id,
      publicLabel: productCards.publicLabel,
      selectFee: productCards.selectFee,
    })
    .from(productCards)
    .where(and(...conds))
    .orderBy(asc(productCards.id))
    .limit(100);
}

/** 按 ID 查询卡密归属与加价信息（用于下单前预检） */
export async function findSelectableCardByIdRepo(db: AppDatabase, cardId: number) {
  const rows = await db
    .select({
      id: productCards.id,
      productId: productCards.productId,
      ownerAgentId: productCards.ownerAgentId,
      specId: productCards.specId,
      status: productCards.status,
      isLoop: productCards.isLoop,
      publicLabel: productCards.publicLabel,
      selectFee: productCards.selectFee,
    })
    .from(productCards)
    .where(eq(productCards.id, cardId))
    .limit(1);
  return rows[0] ?? null;
}

/** 检测指定非循环预选卡密是否正被其他活跃在途订单软锁定 */
export async function isSelectableCardLockedByOtherOrderRepo(
  db: AppDatabase,
  cardId: number,
  excludeOrderNo?: string
): Promise<boolean> {
  const rows = await db
    .select({ id: productCards.id })
    .from(productCards)
    .where(
      and(
        eq(productCards.id, cardId),
        eq(productCards.status, 'available'),
        notLockedByActiveSelectableOrderSql(db, excludeOrderNo)
      )
    )
    .limit(1);
  return rows.length === 0;
}

/** 统计同一买家/邮箱/IP 当前持有的未过期 pending_payment 非循环预选卡密锁单数量（防恶意囤号 DoS） */
export async function countActivePendingSelectableLocksForActorRepo(
  db: AppDatabase,
  params: { userId?: number | null; email?: string; buyerIp?: string }
): Promise<number> {
  const actorConds: SQL[] = [];
  if (params.userId && params.userId > 0) actorConds.push(eq(orders.userId, params.userId));
  const cleanEmail = (params.email || '').trim().toLowerCase();
  if (cleanEmail) actorConds.push(sql`lower(trim(${orders.contactEmail})) = ${cleanEmail}`);
  const cleanIp = (params.buyerIp || '').trim();
  if (cleanIp) actorConds.push(eq(orders.buyerIp, cleanIp));
  if (actorConds.length === 0) return 0;

  const rows = await db
    .select({
      c: sql<number>`count(DISTINCT CAST((${paymentIntents.payloadJson} ->> '$.fulfillment.selectedCardId') AS INTEGER))`,
    })
    .from(paymentIntents)
    .innerJoin(orders, eq(orders.orderNo, paymentIntents.bizRef))
    .innerJoin(
      productCards,
      sql`${productCards.id} = CAST((${paymentIntents.payloadJson} ->> '$.fulfillment.selectedCardId') AS INTEGER)`
    )
    .where(
      and(
        eq(paymentIntents.bizType, 'order'),
        gt(sql`CAST((${paymentIntents.payloadJson} ->> '$.fulfillment.selectedCardId') AS INTEGER)`, 0),
        eq(orders.status, 'pending_payment'),
        eq(paymentIntents.status, 'pending'),
        sql`datetime(${paymentIntents.expiresAt}) > datetime('now')`,
        eq(productCards.isLoop, 0),
        or(...actorConds)
      )
    );
  return Number(rows[0]?.c ?? 0);
}

/** 履约时二次核验预选卡密归属、规格与可用状态（已付订单以 CAS claimSingleCardAtomic 裁决并发唯一胜出者，避免后置关开关导致已付单误失败） */
export async function findAvailableSelectableCardForFulfillRepo(
  db: AppDatabase,
  params: {
    cardId: number;
    productId: number;
    productOwnerAgentId: number;
    specId: string;
    orderNo?: string;
  }
) {
  const rows = await db
    .select({
      id: productCards.id,
      cardContent: productCards.cardContent,
      isLoop: productCards.isLoop,
      publicLabel: productCards.publicLabel,
    })
    .from(productCards)
    .where(
      and(
        eq(productCards.id, params.cardId),
        eq(productCards.productId, params.productId),
        eq(productCards.ownerAgentId, params.productOwnerAgentId),
        eq(productCards.specId, params.specId),
        eq(productCards.status, 'available')
      )
    )
    .limit(1);
  return rows[0] ?? null;
}

/** 套餐部分履约失败回滚时，将已落库的上游直采记录隔离标记为 bundle_rollback / orphan 供运维核销，同时不阻断买家即时退款 */
export async function quarantineBundleUpstreamAttemptsRepo(
  db: AppDatabase,
  localOrderNo: string,
  reason: string,
  guard?: SQL
): Promise<void> {
  await db
    .update(upstreamOrders)
    .set({
      purpose: 'bundle_rollback',
      status: 'orphan',
      errorMessage: reason.slice(0, 500),
      updatedAt: sql`datetime('now')`,
    })
    .where(and(eq(upstreamOrders.localOrderNo, localOrderNo), guard));
}

/** 查询指定商品与规格的可用循环卡密（用于余额恢复与断点重入） */
export async function listAvailableLoopCardsForSpecRepo(
  db: AppDatabase,
  params: {
    productId: number;
    productOwnerAgentId: number;
    specId: string;
  }
) {
  return db
    .select({
      id: productCards.id,
      cardContent: productCards.cardContent,
      publicLabel: productCards.publicLabel,
    })
    .from(productCards)
    .where(
      and(
        eq(productCards.productId, params.productId),
        eq(productCards.ownerAgentId, params.productOwnerAgentId),
        eq(productCards.specId, params.specId),
        eq(productCards.status, 'available'),
        eq(productCards.isLoop, 1)
      )
    )
    .orderBy(asc(productCards.id))
    .limit(20);
}

/** 查询待发送订阅到期续费提醒的已交付订单 */
export async function listExpiringDeliveredOrdersRepo(db: AppDatabase, limit = 100) {
  return db
    .select({
      id: orders.id,
      orderNo: orders.orderNo,
      publicOrderNo: orders.publicOrderNo,
      agentId: orders.agentId,
      contactEmail: orders.contactEmail,
      productId: orders.productId,
      productTitle: orders.productTitle,
      specId: orders.specId,
      specName: orders.specName,
      lookupUrl: orders.lookupUrl,
      warrantyType: orders.warrantyType,
      warrantyDays: orders.warrantyDays,
      deliveredAt: orders.deliveredAt,
    })
    .from(orders)
    .where(
      and(
        eq(orders.status, 'delivered'),
        eq(orders.renewalRemindedAt, ''),
        gt(orders.warrantyDays, 0),
        isNotNull(orders.deliveredAt)
      )
    )
    .limit(limit);
}

/** CAS 原子标记订单已完成续费提醒，防止并发定时任务重复发信 */
export async function markOrderRenewalRemindedCasRepo(
  db: AppDatabase,
  orderId: number,
  nowIso: string,
  guard?: SQL
): Promise<boolean> {
  const marked = await db
    .update(orders)
    .set({ renewalRemindedAt: nowIso })
    .where(and(eq(orders.id, orderId), eq(orders.renewalRemindedAt, ''), guard))
    .returning({ id: orders.id });
  return marked.length === 1;
}
