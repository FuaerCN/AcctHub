import { and, eq, exists, inArray, notExists, type SQL, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import { orders, productCards, products, walletEvents } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { safeJsonParse } from '../../infra/http';
import { walletEventKey } from '../account/wallet-event.repo';

export interface BundleOrderClaimsSnapshot {
  v: 1;
  step: number;
  done: boolean;
  seats: Array<[number, number]>;
  manuals: Array<[number, number]>;
  sales: Array<[number, number]>;
  sealedPayload?: string;
}

export const bundleOrderClaimsKey = (orderNo: string) => walletEventKey('bundle-order-claims', orderNo);

export function parseBundleOrderClaimsSnapshot(
  raw: string | null | undefined
): BundleOrderClaimsSnapshot | null {
  if (!raw?.startsWith('{')) return null;
  const parsed = safeJsonParse<Partial<BundleOrderClaimsSnapshot>>(raw, {});
  if (parsed.v !== 1 || typeof parsed.done !== 'boolean') return null;
  const toPairs = (arr: unknown): Array<[number, number]> =>
    Array.isArray(arr)
      ? arr.filter(
          (item): item is [number, number] =>
            Array.isArray(item) &&
            item.length === 2 &&
            Number.isSafeInteger(item[0]) &&
            item[0] > 0 &&
            Number.isSafeInteger(item[1]) &&
            item[1] > 0
        )
      : [];
  return {
    v: 1,
    step: Number.isSafeInteger(parsed.step) ? Number(parsed.step) : 0,
    done: parsed.done,
    seats: toPairs(parsed.seats),
    manuals: toPairs(parsed.manuals),
    sales: toPairs(parsed.sales),
    ...(typeof parsed.sealedPayload === 'string' && parsed.sealedPayload
      ? { sealedPayload: parsed.sealedPayload }
      : {}),
  };
}

/** 读取组合套餐履约子项扣库与加密凭证快照 */
export async function readBundleOrderClaimsRepo(
  db: AppDatabase,
  orderNo: string
): Promise<BundleOrderClaimsSnapshot | null> {
  const row = await db
    .select({ attemptId: walletEvents.attemptId })
    .from(walletEvents)
    .where(eq(walletEvents.eventKey, bundleOrderClaimsKey(orderNo)))
    .get();
  return parseBundleOrderClaimsSnapshot(row?.attemptId);
}

/** 初始化组合套餐履约快照事件槽位 */
export async function initBundleOrderClaimsRepo(
  db: AppDatabase,
  orderNo: string,
  initial: BundleOrderClaimsSnapshot,
  guard?: SQL
): Promise<boolean> {
  const key = bundleOrderClaimsKey(orderNo);
  const payload = JSON.stringify(initial);
  await db
    .insert(walletEvents)
    .select(sql`select ${key}, ${payload}, 0, datetime('now') where ${guard ?? sql`1`}`)
    .onConflictDoUpdate({
      target: walletEvents.eventKey,
      set: { attemptId: payload, amount: 0, createdAt: sql`datetime('now')` },
      setWhere: guard,
    });
  const row = await db
    .select({ attemptId: walletEvents.attemptId })
    .from(walletEvents)
    .where(eq(walletEvents.eventKey, key))
    .get();
  return row?.attemptId === payload;
}

/** 单事务原子占用套餐子商品车队席位并同步持久化快照，消除扣库与记账间的崩溃窗 */
export async function claimBundleChildSeatWithSnapshotRepo(
  db: AppDatabase,
  input: {
    orderNo: string;
    productId: number;
    quantity: number;
    nextSnapshot: BundleOrderClaimsSnapshot;
    guard?: SQL;
  }
): Promise<number | null> {
  const key = bundleOrderClaimsKey(input.orderNo);
  const nextJson = JSON.stringify(input.nextSnapshot);
  const [, , rows] = await db.batch([
    db
      .update(products)
      .set({
        seatUsed: sql`${products.seatUsed} + ${input.quantity}`,
        salesCount: sql`${products.salesCount} + ${input.quantity}`,
      })
      .where(
        and(
          eq(products.id, input.productId),
          sql`(${products.seatTotal} - ${products.seatUsed}) >= ${input.quantity}`,
          input.guard
        )
      ),
    db
      .update(walletEvents)
      .set({ attemptId: nextJson })
      .where(and(eq(walletEvents.eventKey, key), sql`changes() = 1`)),
    db
      .select({
        attemptId: walletEvents.attemptId,
        seatUsed: sql<number>`(SELECT ${products.seatUsed} FROM ${products} WHERE ${products.id} = ${input.productId})`,
      })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, key)),
  ]);
  return rows[0]?.attemptId === nextJson ? Number(rows[0].seatUsed) : null;
}

/** 单事务原子扣减套餐子商品手动库存并同步持久化快照 */
export async function claimBundleChildManualWithSnapshotRepo(
  db: AppDatabase,
  input: {
    orderNo: string;
    productId: number;
    quantity: number;
    nextSnapshot: BundleOrderClaimsSnapshot;
    guard?: SQL;
  }
): Promise<boolean> {
  const key = bundleOrderClaimsKey(input.orderNo);
  const nextJson = JSON.stringify(input.nextSnapshot);
  const [, , rows] = await db.batch([
    db
      .update(products)
      .set({
        manualStock: sql`${products.manualStock} - ${input.quantity}`,
        salesCount: sql`${products.salesCount} + ${input.quantity}`,
      })
      .where(
        and(eq(products.id, input.productId), sql`${products.manualStock} >= ${input.quantity}`, input.guard)
      ),
    db
      .update(walletEvents)
      .set({ attemptId: nextJson })
      .where(and(eq(walletEvents.eventKey, key), sql`changes() = 1`)),
    db.select({ attemptId: walletEvents.attemptId }).from(walletEvents).where(eq(walletEvents.eventKey, key)),
  ]);
  return rows[0]?.attemptId === nextJson;
}

/** 单事务原子递增套餐关联销量游标并同步持久化快照 */
export async function incrementBundleProductSalesWithSnapshotRepo(
  db: AppDatabase,
  input: {
    orderNo: string;
    productId: number;
    quantity: number;
    nextSnapshot: BundleOrderClaimsSnapshot;
    guard?: SQL;
  }
): Promise<number | null> {
  const key = bundleOrderClaimsKey(input.orderNo);
  const nextJson = JSON.stringify(input.nextSnapshot);
  const [, , rows] = await db.batch([
    db
      .update(products)
      .set({ salesCount: sql`${products.salesCount} + ${input.quantity}` })
      .where(and(eq(products.id, input.productId), input.guard)),
    db
      .update(walletEvents)
      .set({ attemptId: nextJson })
      .where(and(eq(walletEvents.eventKey, key), sql`changes() = 1`)),
    db
      .select({
        attemptId: walletEvents.attemptId,
        salesCount: sql<number>`(SELECT ${products.salesCount} FROM ${products} WHERE ${products.id} = ${input.productId})`,
      })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, key)),
  ]);
  return rows[0]?.attemptId === nextJson ? Number(rows[0].salesCount) : null;
}

/** 原子固化套餐全套子品已交付加密凭证快照（供崩溃重入幂等恢复） */
export async function markBundleOrderClaimsDoneRepo(
  db: AppDatabase,
  orderNo: string,
  doneSnapshot: BundleOrderClaimsSnapshot,
  guard?: SQL
): Promise<boolean> {
  const key = bundleOrderClaimsKey(orderNo);
  const rows = await db
    .update(walletEvents)
    .set({ attemptId: JSON.stringify(doneSnapshot), amount: 1 })
    .where(and(eq(walletEvents.eventKey, key), guard))
    .returning({ key: walletEvents.eventKey });
  return rows.length > 0;
}

/** 单事务幂等回滚组合套餐已扣减的全部子商品席位、手动库存、销量及已认领卡密（严禁回滚已交付/已支付/上游履约中终态订单） */
export async function rollbackBundleOrderClaimsRepo(
  db: AppDatabase,
  orderNo: string,
  guard?: SQL
): Promise<boolean> {
  const key = bundleOrderClaimsKey(orderNo);
  const snap = await readBundleOrderClaimsRepo(db, orderNo);
  const orderNotFinalized = notExists(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(eq(orders.orderNo, orderNo), inArray(orders.status, ['delivered', 'paid', 'upstream_pending']))
      )
  );
  const hasSnap = exists(
    db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, key))
  );
  const statements: BatchItem<'sqlite'>[] = [
    db
      .update(productCards)
      .set({ status: 'available', orderNo: null, soldAt: null })
      .where(
        and(eq(productCards.orderNo, orderNo), eq(productCards.status, 'sold'), orderNotFinalized, guard)
      )
      .returning({ id: productCards.id }),
  ];
  if (snap) {
    for (const [pid, qty] of snap.seats) {
      statements.push(
        db
          .update(products)
          .set({
            seatUsed: sql`max(0, ${products.seatUsed} - ${qty})`,
            salesCount: sql`max(0, ${products.salesCount} - ${qty})`,
          })
          .where(and(eq(products.id, pid), hasSnap, orderNotFinalized, guard))
      );
    }
    for (const [pid, qty] of snap.manuals) {
      statements.push(
        db
          .update(products)
          .set({
            manualStock: sql`${products.manualStock} + ${qty}`,
            salesCount: sql`max(0, ${products.salesCount} - ${qty})`,
          })
          .where(and(eq(products.id, pid), hasSnap, orderNotFinalized, guard))
      );
    }
    for (const [pid, qty] of snap.sales) {
      statements.push(
        db
          .update(products)
          .set({ salesCount: sql`max(0, ${products.salesCount} - ${qty})` })
          .where(and(eq(products.id, pid), hasSnap, orderNotFinalized, guard))
      );
    }
    statements.push(
      db
        .delete(walletEvents)
        .where(and(eq(walletEvents.eventKey, key), orderNotFinalized, guard))
        .returning({ key: walletEvents.eventKey })
    );
  }
  const results = await db.batch(statements as [BatchItem<'sqlite'>, ...BatchItem<'sqlite'>[]]);
  const releasedCards = Array.isArray(results[0]) ? results[0] : [];
  const deletedSnap = snap && Array.isArray(results[results.length - 1]) ? results[results.length - 1] : [];
  return deletedSnap.length > 0 || releasedCards.length > 0;
}
