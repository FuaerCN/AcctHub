import { and, desc, eq, inArray, lte, ne, not, notExists, sql } from 'drizzle-orm';
import {
  type OutboundWebhookRow,
  orderRefunds,
  orders,
  outboundWebhooks,
  products,
  walletEvents,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { prepareAffiliateRewardAfterOrderFinalization } from '../account/affiliate-posting.repo';
import { walletEventKey } from '../account/wallet-event.repo';
import { clearBalanceOrderStock } from '../orders/orders.balance-recovery.repo';
import { countUpstreamSaleAfterDelivery } from '../orders/orders.repo';
import { orderAbortRequested } from '../orders/orders.wallet.repo';

export async function listOutboundWebhooksRepo(
  db: AppDatabase,
  ownerAgentId = 0
): Promise<OutboundWebhookRow[]> {
  return db
    .select()
    .from(outboundWebhooks)
    .where(eq(outboundWebhooks.ownerAgentId, ownerAgentId))
    .orderBy(desc(outboundWebhooks.id));
}

export async function listEnabledOutboundWebhooksRepo(
  db: AppDatabase,
  ownerAgentId = 0
): Promise<OutboundWebhookRow[]> {
  return db
    .select()
    .from(outboundWebhooks)
    .where(and(eq(outboundWebhooks.ownerAgentId, ownerAgentId), eq(outboundWebhooks.enabled, 1)))
    .orderBy(desc(outboundWebhooks.id));
}

export async function findOutboundWebhookByIdRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId = 0
): Promise<OutboundWebhookRow | null> {
  const rows = await db
    .select()
    .from(outboundWebhooks)
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.ownerAgentId, ownerAgentId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function createOutboundWebhookRepo(
  db: AppDatabase,
  row: typeof outboundWebhooks.$inferInsert
): Promise<OutboundWebhookRow> {
  const [created] = await db.insert(outboundWebhooks).values(row).returning();
  return created;
}

export async function updateOutboundWebhookRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId: number,
  patch: Partial<typeof outboundWebhooks.$inferInsert>
): Promise<OutboundWebhookRow | null> {
  const rows = await db
    .update(outboundWebhooks)
    .set(patch)
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.ownerAgentId, ownerAgentId)))
    .returning();
  return rows[0] ?? null;
}

export async function deleteOutboundWebhookRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId: number
): Promise<boolean> {
  const rows = await db
    .delete(outboundWebhooks)
    .where(and(eq(outboundWebhooks.id, id), eq(outboundWebhooks.ownerAgentId, ownerAgentId)))
    .returning({ id: outboundWebhooks.id });
  return rows.length > 0;
}

export async function recordWebhookDeliveryResultRepo(
  db: AppDatabase,
  id: number,
  status: number,
  error: string
): Promise<void> {
  await db
    .update(outboundWebhooks)
    .set({
      lastStatus: status,
      lastError: error.slice(0, 300),
      lastTriggeredAt: new Date().toISOString(),
    })
    .where(eq(outboundWebhooks.id, id));
}

export async function findOrderForWebhookFulfillRepo(db: AppDatabase, orderNo: string) {
  const rows = await db
    .select({
      order: orders,
      prodSpecsJson: products.specsJson,
      prodDeliveryType: products.deliveryType,
    })
    .from(orders)
    .leftJoin(products, eq(products.id, orders.productId))
    .where(eq(orders.orderNo, orderNo))
    .limit(1);
  return rows[0] ?? null;
}

/** 检查订单是否已登记在途或已完成的退款记录，防止外部回调在退款提交期间抢跑发货造成钱货两失 */
export async function hasActiveOrderRefundRepo(db: AppDatabase, orderNo: string): Promise<boolean> {
  const rows = await db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orderNo), ne(orderRefunds.status, 'failed')))
    .limit(1);
  return rows.length > 0;
}

/** CAS 原子将主站允许状态且无在途退款/撤销锁的订单推进至已交付，同步上游状态与首次出卡销量 */
export async function applyWebhookOrderFulfillCasRepo(
  db: AppDatabase,
  orderNo: string,
  allowedStatuses: string[],
  sealedPayload: string,
  opts?: { countUpstreamSale?: boolean }
): Promise<boolean> {
  const activeRefundSubquery = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orders.orderNo), ne(orderRefunds.status, 'failed')));

  const finalizeStmt = db
    .update(orders)
    .set({
      status: 'delivered',
      deliveredPayload: sealedPayload,
      deliveredAt: new Date().toISOString(),
      upstreamStatus: sql`CASE WHEN ${orders.fulfillmentSource} = 'upstream' THEN 'delivered' ELSE ${orders.upstreamStatus} END`,
      upstreamError: sql`CASE WHEN ${orders.fulfillmentSource} = 'upstream' THEN '' ELSE ${orders.upstreamError} END`,
    })
    .where(
      and(
        eq(orders.orderNo, orderNo),
        eq(orders.productOwnerAgentId, 0),
        not(orderAbortRequested(db, orderNo)),
        inArray(orders.status, allowedStatuses),
        notExists(activeRefundSubquery)
      )
    )
    .returning({ id: orders.id });
  const rewards = await prepareAffiliateRewardAfterOrderFinalization(db, orderNo, 'delivered');
  const sales = opts?.countUpstreamSale ? [countUpstreamSaleAfterDelivery(db, orderNo)] : [];
  const [updated] = await db.batch([finalizeStmt, ...sales, clearBalanceOrderStock(db, orderNo), ...rewards]);
  return updated.length === 1;
}

export async function updateWebhookOrderCommissionRepo(
  db: AppDatabase,
  orderNo: string,
  commissionAmount: number
): Promise<void> {
  await db
    .update(orders)
    .set({ commissionAmount })
    .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'delivered')));
}

/** 在 D1 中跨 Isolate 原子抢占入站 Webhook 重放槽位，已过期槽位允许自动回收 */
export async function claimInboundWebhookReplayRepo(
  db: AppDatabase,
  replayKey: string,
  nowSec: number,
  expiresAtSec: number
): Promise<boolean> {
  const eventKey = walletEventKey('webhook-inbound-replay', replayKey);
  const cleanupStmt = db
    .delete(walletEvents)
    .where(and(eq(walletEvents.eventKey, eventKey), lte(walletEvents.amount, nowSec)));
  const insertStmt = db
    .insert(walletEvents)
    .values({
      eventKey,
      attemptId: crypto.randomUUID(),
      amount: expiresAtSec,
    })
    .onConflictDoNothing({ target: walletEvents.eventKey })
    .returning({ eventKey: walletEvents.eventKey });
  const [, inserted] = await db.batch([cleanupStmt, insertStmt]);
  return inserted.length === 1;
}

/** 非终态校验失败时释放 D1 重放槽位，允许上游修复后重传 */
export async function releaseInboundWebhookReplayRepo(db: AppDatabase, replayKey: string): Promise<void> {
  const eventKey = walletEventKey('webhook-inbound-replay', replayKey);
  await db.delete(walletEvents).where(eq(walletEvents.eventKey, eventKey));
}
