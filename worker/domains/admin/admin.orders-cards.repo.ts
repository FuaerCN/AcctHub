import { and, desc, eq, exists, inArray, ne, notExists, notInArray, or, sql } from 'drizzle-orm';
import { orderRefunds, orders, paymentIntents } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { containsInsensitiveLike } from '../../infra/sql-like';
import { prepareAffiliateRewardAfterOrderFinalization } from '../account/affiliate-posting.repo';
import {
  buildClearImmediateRiskFlashSaleStatement,
  clearBalanceOrderStock,
} from '../orders/orders.balance-recovery.repo';
import { clearRefundedDirectCollectFloorEventsRepo } from '../payment/payment-posting.repo';

export { clearRefundedDirectCollectFloorEventsRepo };

export async function searchAdminOrdersRepo(
  db: AppDatabase,
  query: { q?: string; status?: string; payment_method?: string; page: number; page_size: number }
) {
  const conds = [];
  if (query.q) {
    conds.push(
      or(
        containsInsensitiveLike(orders.orderNo, query.q),
        containsInsensitiveLike(orders.publicOrderNo, query.q),
        containsInsensitiveLike(orders.contactEmail, query.q),
        containsInsensitiveLike(orders.buyerIp, query.q),
        containsInsensitiveLike(orders.productTitle, query.q)
      )
    );
  }
  if (query.status && query.status !== 'all') {
    conds.push(eq(orders.status, query.status));
  }
  if (query.payment_method && query.payment_method !== 'all') {
    conds.push(eq(orders.paymentMethod, query.payment_method));
  }
  const whereClause = conds.length > 0 ? and(...conds) : undefined;
  const pageSize = query.page_size;
  const offset = (query.page - 1) * pageSize;

  const [countRows, rows] = await Promise.all([
    db.select({ c: sql<number>`count(*)` }).from(orders).where(whereClause),
    db.select().from(orders).where(whereClause).orderBy(desc(orders.id)).limit(pageSize).offset(offset),
  ]);
  return { total: Number(countRows[0]?.c || 0), rows };
}

export async function findPaymentIntentByNoRepo(db: AppDatabase, intentNo: string) {
  const rows = await db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, intentNo)).limit(1);
  return rows[0] ?? null;
}

export async function lockOrderForAdminFulfillCasRepo(
  db: AppDatabase,
  orderNo: string,
  allowedStatuses: string[]
): Promise<boolean> {
  const activeRefund = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orders.orderNo), ne(orderRefunds.status, 'failed')));
  const locked = await db
    .update(orders)
    .set({ status: 'processing' })
    .where(and(eq(orders.orderNo, orderNo), inArray(orders.status, allowedStatuses), notExists(activeRefund)))
    .returning({ id: orders.id });
  return locked.length === 1;
}

export async function restoreOrderStatusRepo(
  db: AppDatabase,
  orderNo: string,
  status: string
): Promise<void> {
  await db
    .update(orders)
    .set({ status })
    .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'processing')));
}

export async function completeAdminOrderFulfillRepo(
  db: AppDatabase,
  orderNo: string,
  patch: Partial<typeof orders.$inferInsert>
): Promise<boolean> {
  const activeRefund = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orders.orderNo), ne(orderRefunds.status, 'failed')));
  const updateOrder = db
    .update(orders)
    .set(patch)
    .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'processing'), notExists(activeRefund)))
    .returning({ id: orders.id });
  if (patch.status && patch.status !== 'risk_review') {
    const rewards = await prepareAffiliateRewardAfterOrderFinalization(db, orderNo, patch.status);
    const [updated] = await db.batch([
      updateOrder,
      buildClearImmediateRiskFlashSaleStatement(
        db,
        orderNo,
        exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, orderNo), notInArray(orders.status, ['risk_review', 'processing'])))
        )
      ),
      ...(patch.status !== 'processing' ? [clearBalanceOrderStock(db, orderNo)] : []),
      ...rewards,
    ]);
    return updated.length === 1;
  }
  const updated = await updateOrder;
  return updated.length === 1;
}
