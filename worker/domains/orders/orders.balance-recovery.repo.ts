import { and, asc, eq, exists, gte, inArray, notExists, or, type SQL, sql } from 'drizzle-orm';
import { coupons, orders, productCards, products, walletEvents } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { commitWalletEvent, readWalletEvent, walletEventKey } from '../account/wallet-event.repo';
import {
  balanceOrderCouponKey,
  balanceOrderExpired,
  balanceOrderFlashSaleStartKey,
  balanceOrderRiskFlashSaleKey,
  balanceOrderRiskSelectedCardKey,
  directOrderCouponKey,
  orderDebitKey,
  parseFlashSaleRoundMarker,
} from './orders.wallet.repo';

export {
  balanceOrderFlashSaleStartKey,
  balanceOrderRiskFlashSaleKey,
  balanceOrderRiskSelectedCardKey,
  directOrderCouponKey,
  parseFlashSaleRoundMarker,
};

export type LocalStockMode = 'cards' | 'manual' | 'seats';

const stockModes = ['cards', 'manual', 'seats'] as const;
const localStockKey = (orderNo: string, mode: LocalStockMode) =>
  walletEventKey('balance-order-stock', orderNo, mode);
export const bundleOrderClaimsKey = (orderNo: string) => walletEventKey('bundle-order-claims', orderNo);
export const balanceOrderFlashSaleKey = (orderNo: string) =>
  walletEventKey('balance-order-flash-sale', orderNo);
export const balanceOrderRiskGroupBuyKey = (orderNo: string) =>
  walletEventKey('balance-order-risk-group-buy', orderNo);

/** 构建在订单进入 risk_review 时原子落盘即时秒杀身份与所属场次起止时间标记的语句 */
export function buildMarkImmediateRiskFlashSaleStatement(
  db: AppDatabase,
  orderNo: string,
  quantity = 1,
  flashSaleStartAt = '',
  flashSaleEndAt = ''
) {
  const trimmedStart = flashSaleStartAt.trim();
  const trimmedEnd = flashSaleEndAt.trim();
  const attemptMarker = trimmedStart || trimmedEnd ? `fs:${trimmedStart}|${trimmedEnd}` : crypto.randomUUID();
  return db
    .insert(walletEvents)
    .select(
      sql`select ${balanceOrderRiskFlashSaleKey(orderNo)}, ${attemptMarker}, ${quantity}, datetime('now')
        where ${exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'risk_review')))
        )}`
    )
    .onConflictDoNothing({ target: walletEvents.eventKey });
}

/** 读取即时风控待审订单持久化的秒杀数量与场次起止时间快照 */
export async function readImmediateRiskFlashSaleMarkerRepo(
  db: AppDatabase,
  orderNo: string
): Promise<{
  quantity: number;
  hasRoundMarker: boolean;
  flashSaleStartAt: string;
  flashSaleEndAt: string;
} | null> {
  const row = await db
    .select({ amount: walletEvents.amount, attemptId: walletEvents.attemptId })
    .from(walletEvents)
    .where(eq(walletEvents.eventKey, balanceOrderRiskFlashSaleKey(orderNo)))
    .get();
  const qty = Math.floor(Number(row?.amount ?? 0));
  if (!row || qty <= 0) return null;
  const parsed = parseFlashSaleRoundMarker(row.attemptId);
  return {
    quantity: qty,
    hasRoundMarker: parsed.startAt !== null,
    flashSaleStartAt: parsed.startAt ?? '',
    flashSaleEndAt: parsed.endAt ?? '',
  };
}

/** 构建在订单进入 risk_review 时原子落盘即时拼团意图标记的语句（-1=开团，>0=参团目标 sessionId） */
export function buildMarkImmediateRiskGroupBuyStatement(
  db: AppDatabase,
  orderNo: string,
  markerValue: number
) {
  return db
    .insert(walletEvents)
    .select(
      sql`select ${balanceOrderRiskGroupBuyKey(orderNo)}, ${crypto.randomUUID()}, ${markerValue}, datetime('now')
        where ${exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'risk_review')))
        )}`
    )
    .onConflictDoNothing({ target: walletEvents.eventKey });
}

/** 构建在订单进入 risk_review 时原子落盘即时预选卡密软锁标记的语句 */
export function buildMarkImmediateRiskSelectedCardStatement(
  db: AppDatabase,
  orderNo: string,
  selectedCardId: number
) {
  return db
    .insert(walletEvents)
    .select(
      sql`select ${balanceOrderRiskSelectedCardKey(orderNo)}, ${crypto.randomUUID()}, ${selectedCardId}, datetime('now')
        where ${exists(
          db
            .select({ id: orders.id })
            .from(orders)
            .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'risk_review')))
        )}`
    )
    .onConflictDoNothing({ target: walletEvents.eventKey });
}

/** 读取即时风控待审订单绑定的预选卡密 ID */
export async function readImmediateRiskSelectedCardIdRepo(
  db: AppDatabase,
  orderNo: string
): Promise<number | null> {
  const evt = await readWalletEvent(db, balanceOrderRiskSelectedCardKey(orderNo));
  const cardId = Math.floor(Number(evt?.amount ?? 0));
  return cardId > 0 ? cardId : null;
}

/** 构建清理即时风控单秒杀、拼团与预选卡密标记的语句（支持可选附加守卫条件） */
export function buildClearImmediateRiskFlashSaleStatement(db: AppDatabase, orderNo: string, guard?: SQL) {
  return db
    .delete(walletEvents)
    .where(
      and(
        inArray(walletEvents.eventKey, [
          balanceOrderRiskFlashSaleKey(orderNo),
          balanceOrderRiskGroupBuyKey(orderNo),
          balanceOrderRiskSelectedCardKey(orderNo),
        ]),
        guard
      )
    );
}

/**
 * 清理订单本地库存与核销检查点：
 * - 本地库存断点（cards/manual/seats）与组合套餐子品扣库快照在离开 processing 后即可清理；
 * - 优惠券与秒杀核销凭证在未真正交付（paid / grouping / upstream_pending / risk_review / fulfillment_failed / awaiting_agent_funding）期间不得提前清除，确保后续未交付退款可精确回滚额度。
 */
export function clearBalanceOrderStock(
  db: AppDatabase,
  orderNo: string,
  options?: { allowRefunded?: boolean }
) {
  const allowRefunded = options?.allowRefunded === true;
  const localStockKeys = [
    ...stockModes.map((mode) => localStockKey(orderNo, mode)),
    bundleOrderClaimsKey(orderNo),
  ];
  const rollbackableQuotaKeys = [
    balanceOrderCouponKey(orderNo),
    directOrderCouponKey(orderNo),
    balanceOrderFlashSaleKey(orderNo),
    balanceOrderFlashSaleStartKey(orderNo),
  ];
  const quotaClearCondition = allowRefunded
    ? sql`${orders.status} NOT IN ('processing', 'grouping', 'paid', 'upstream_pending', 'risk_review', 'fulfillment_failed', 'awaiting_agent_funding')`
    : sql`${orders.status} NOT IN ('processing', 'refunded', 'grouping', 'paid', 'upstream_pending', 'risk_review', 'fulfillment_failed', 'awaiting_agent_funding')`;
  const stockClearCondition = allowRefunded
    ? sql`${orders.status} <> 'processing'`
    : sql`${orders.status} NOT IN ('processing', 'refunded')`;
  return db.delete(walletEvents).where(
    and(
      or(
        inArray(walletEvents.eventKey, localStockKeys),
        and(
          inArray(walletEvents.eventKey, rollbackableQuotaKeys),
          exists(
            db
              .select({ id: orders.id })
              .from(orders)
              .where(and(eq(orders.orderNo, orderNo), quotaClearCondition))
          )
        )
      ),
      exists(
        db
          .select({ id: orders.id })
          .from(orders)
          .where(and(eq(orders.orderNo, orderNo), stockClearCondition))
      )
    )
  );
}

export async function readBalanceOrderStock(db: AppDatabase, orderNo: string) {
  const row = await db
    .select({ key: walletEvents.eventKey, endSeat: walletEvents.amount })
    .from(walletEvents)
    .where(
      inArray(
        walletEvents.eventKey,
        stockModes.map((mode) => localStockKey(orderNo, mode))
      )
    )
    .get();
  if (!row) return null;
  const mode = stockModes.find((candidate) => localStockKey(orderNo, candidate) === row.key);
  return mode ? { mode, endSeat: row.endSeat } : null;
}

function buildOrderScopedCouponAvailableWhere(db: AppDatabase, orderNo: string, couponId: number) {
  const expectedOwner = db
    .select({ ownerId: sql<number>`coalesce(${orders.agentId}, 0)` })
    .from(orders)
    .where(eq(orders.orderNo, orderNo))
    .limit(1);
  return and(
    eq(coupons.id, couponId),
    eq(coupons.ownerAgentId, sql`coalesce((${expectedOwner}), 0)`),
    eq(coupons.isActive, 1),
    sql`(${coupons.maxUses} <= 0 OR ${coupons.usedCount} < ${coupons.maxUses})`,
    sql`(${coupons.expiresAt} IS NULL OR trim(${coupons.expiresAt}) = '' OR datetime(${coupons.expiresAt}) > datetime('now'))`
  );
}

export async function claimBalanceOrderCoupon(
  db: AppDatabase,
  orderNo: string,
  couponId: number,
  guard: SQL
) {
  const available = buildOrderScopedCouponAvailableWhere(db, orderNo, couponId);
  const event = await commitWalletEvent(
    db,
    {
      eventKey: balanceOrderCouponKey(orderNo),
      amount: couponId,
      when: and(guard, exists(db.select({ id: coupons.id }).from(coupons).where(available))),
    },
    (owned) => [
      db
        .update(coupons)
        .set({ usedCount: sql`${coupons.usedCount} + 1` })
        .where(and(available, owned)),
    ]
  );
  return event.amount !== null;
}

/** 非余额即时单（全额推广金 / demo_instant / 掉单人工补认）原子核销优惠券并写入持久化事件凭证（严格绑定订单所属站点与有效期） */
export async function claimDirectOrderCoupon(
  db: AppDatabase,
  orderNo: string,
  couponId: number,
  options?: { skipExpiryCheck?: boolean }
): Promise<boolean> {
  const expectedOwner = db
    .select({ ownerId: sql<number>`coalesce(${orders.agentId}, 0)` })
    .from(orders)
    .where(eq(orders.orderNo, orderNo))
    .limit(1);
  const available = and(
    eq(coupons.id, couponId),
    eq(coupons.ownerAgentId, sql`coalesce((${expectedOwner}), 0)`),
    eq(coupons.isActive, 1),
    sql`(${coupons.maxUses} <= 0 OR ${coupons.usedCount} < ${coupons.maxUses})`,
    options?.skipExpiryCheck
      ? undefined
      : sql`(${coupons.expiresAt} IS NULL OR trim(${coupons.expiresAt}) = '' OR datetime(${coupons.expiresAt}) > datetime('now'))`
  );
  const event = await commitWalletEvent(
    db,
    {
      eventKey: directOrderCouponKey(orderNo),
      amount: couponId,
      when: exists(db.select({ id: coupons.id }).from(coupons).where(available)),
    },
    (owned) => [
      db
        .update(coupons)
        .set({ usedCount: sql`${coupons.usedCount} + 1` })
        .where(and(available, owned)),
    ]
  );
  return event.amount !== null;
}

function orderNotFinalizedForQuotaRollback(db: AppDatabase, orderNo: string) {
  return notExists(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(
        and(eq(orders.orderNo, orderNo), inArray(orders.status, ['delivered', 'paid', 'upstream_pending']))
      )
  );
}

/** 回滚并清除非余额即时单已记录的优惠券核销事件（仅当事件存在且订单未交付时减扣，幂等防重且无孤儿事件残留） */
export async function rollbackDirectOrderCoupon(db: AppDatabase, orderNo: string): Promise<boolean> {
  const key = directOrderCouponKey(orderNo);
  const event = await readWalletEvent(db, key);
  if (!event || Number(event.amount || 0) <= 0) return false;
  const notFinalized = orderNotFinalizedForQuotaRollback(db, orderNo);
  const hasKey = exists(
    db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, key))
  );
  const [, deleted] = await db.batch([
    db
      .update(coupons)
      .set({ usedCount: sql`max(0, ${coupons.usedCount} - 1)` })
      .where(and(eq(coupons.id, Number(event.amount)), hasKey, notFinalized)),
    db
      .delete(walletEvents)
      .where(and(eq(walletEvents.eventKey, key), notFinalized))
      .returning({ key: walletEvents.eventKey }),
  ]);
  return deleted.length > 0;
}

/** 销量、座位和手工库存随订单断点提交。恢复使用已分配的结果。 */
export async function postBalanceOrderStock(
  db: AppDatabase,
  orderNo: string,
  input: { productId: number; quantity: number; mode: LocalStockMode; guard?: SQL }
): Promise<number | null> {
  const { productId, quantity, mode, guard } = input;
  const effectiveGuard =
    guard ??
    exists(
      db
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'processing')))
    );
  const stock = and(
    eq(products.id, productId),
    mode === 'manual' ? gte(products.manualStock, quantity) : undefined,
    mode === 'seats' ? sql`${products.seatTotal} - ${products.seatUsed} >= ${quantity}` : undefined
  );
  const endSeat = db
    .select({ n: sql`${products.seatUsed} + ${quantity}` })
    .from(products)
    .where(stock);
  const endSales = db
    .select({ n: sql`${products.salesCount} + ${quantity}` })
    .from(products)
    .where(stock);
  const redeemed = await commitWalletEvent(
    db,
    {
      eventKey: localStockKey(orderNo, mode),
      amount: mode === 'seats' ? sql`(${endSeat})` : mode === 'cards' ? sql`(${endSales})` : 1,
      when: and(effectiveGuard, exists(db.select({ id: products.id }).from(products).where(stock))),
    },
    (owned) => [
      db
        .update(products)
        .set({
          salesCount: sql`${products.salesCount} + ${quantity}`,
          manualStock: mode === 'manual' ? sql`${products.manualStock} - ${quantity}` : undefined,
          seatUsed: mode === 'seats' ? sql`${products.seatUsed} + ${quantity}` : undefined,
        })
        .where(and(stock, owned)),
    ]
  );
  return redeemed.amount;
}

/** 订单在 processing 态未能完成终态落库而需回退时，原子回补已记断点的本地库存、销量及已认领卡密 */
export async function rollbackLocalOrderStockCheckpointRepo(
  db: AppDatabase,
  input: { orderNo: string; productId: number; quantity: number; guard?: SQL; allowRefunded?: boolean }
): Promise<void> {
  const { orderNo, productId, quantity, guard, allowRefunded } = input;
  const qty = Math.max(1, Math.floor(Number(quantity || 1)));
  const allowedStatuses = allowRefunded ? (['processing', 'refunded'] as const) : (['processing'] as const);
  const isProcessing = and(
    exists(
      db
        .select({ id: orders.id })
        .from(orders)
        .where(and(eq(orders.orderNo, orderNo), inArray(orders.status, [...allowedStatuses])))
    ),
    guard
  );
  const stockCheckpoint = await readBalanceOrderStock(db, orderNo);
  if (stockCheckpoint) {
    const key = localStockKey(orderNo, stockCheckpoint.mode);
    const hasKey = exists(
      db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, key))
    );
    await db.batch([
      db
        .update(products)
        .set({
          salesCount: sql`max(0, ${products.salesCount} - ${qty})`,
          ...(stockCheckpoint.mode === 'manual'
            ? { manualStock: sql`${products.manualStock} + ${qty}` }
            : {}),
          ...(stockCheckpoint.mode === 'seats'
            ? { seatUsed: sql`max(0, ${products.seatUsed} - ${qty})` }
            : {}),
        })
        .where(and(eq(products.id, productId), hasKey, isProcessing)),
      db.delete(walletEvents).where(and(eq(walletEvents.eventKey, key), isProcessing)),
      db
        .update(productCards)
        .set({ status: 'available', orderNo: null, soldAt: null })
        .where(and(eq(productCards.orderNo, orderNo), eq(productCards.status, 'sold'), isProcessing)),
    ]);
    return;
  }
  await db
    .update(productCards)
    .set({ status: 'available', orderNo: null, soldAt: null })
    .where(and(eq(productCards.orderNo, orderNo), eq(productCards.status, 'sold'), isProcessing));
}

/** 即时订单抢占限时秒杀名额并落断点（校验活动价格、时间窗口与剩余额度，失败或超时退单时自动回滚 flash_sale_sold） */
export async function claimImmediateOrderFlashSaleRepo(
  db: AppDatabase,
  orderNo: string,
  input: {
    productId: number;
    quantity: number;
    guard?: SQL;
    skipTimeWindowCheck?: boolean;
    expectedFlashSaleStartAt?: string;
    expectedFlashSaleEndAt?: string;
  }
): Promise<boolean> {
  const { productId, quantity, guard, skipTimeWindowCheck } = input;
  if (!Number.isSafeInteger(quantity) || quantity <= 0) return false;
  const expectedStartAt =
    input.expectedFlashSaleStartAt !== undefined ? input.expectedFlashSaleStartAt.trim() : undefined;
  const expectedEndAt = (input.expectedFlashSaleEndAt || '').trim();
  const quota = and(
    eq(products.id, productId),
    sql`(${products.flashSaleLimit} <= 0 OR ${products.flashSaleSold} + ${quantity} <= ${products.flashSaleLimit})`,
    expectedStartAt !== undefined
      ? sql`trim(coalesce(${products.flashSaleStartAt}, '')) = ${expectedStartAt}`
      : undefined,
    expectedEndAt ? sql`trim(coalesce(${products.flashSaleEndAt}, '')) = ${expectedEndAt}` : undefined,
    skipTimeWindowCheck
      ? undefined
      : and(
          sql`${products.flashSalePrice} IS NOT NULL AND ${products.flashSalePrice} > 0`,
          sql`trim(${products.flashSaleEndAt}) <> '' AND datetime(${products.flashSaleEndAt}) > datetime('now')`,
          sql`(trim(${products.flashSaleStartAt}) = '' OR datetime(${products.flashSaleStartAt}) <= datetime('now'))`
        )
  );
  const event = await commitWalletEvent(
    db,
    {
      eventKey: balanceOrderFlashSaleKey(orderNo),
      amount: quantity,
      when: and(guard, exists(db.select({ id: products.id }).from(products).where(quota))),
    },
    (owned) => [
      db
        .update(products)
        .set({ flashSaleSold: sql`${products.flashSaleSold} + ${quantity}` })
        .where(and(quota, owned)),
      {
        statement: db
          .insert(walletEvents)
          .select(
            sql`select ${balanceOrderFlashSaleStartKey(orderNo)}, 'fs:' || trim(coalesce(${products.flashSaleStartAt}, '')) || '|' || trim(coalesce(${products.flashSaleEndAt}, '')), ${quantity}, datetime('now') from ${products} where ${and(eq(products.id, productId), owned)}`
          )
          .onConflictDoNothing({ target: walletEvents.eventKey }),
        optional: true,
      },
    ]
  );
  return event.amount !== null;
}

/** 无钱包事件的即时单（如本地演示收银台）中止时回滚已占秒杀名额（严防对已交付订单误回补） */
export async function rollbackImmediateOrderFlashSaleRepo(
  db: AppDatabase,
  orderNo: string,
  productId: number
): Promise<boolean> {
  const key = balanceOrderFlashSaleKey(orderNo);
  const startKey = balanceOrderFlashSaleStartKey(orderNo);
  const [event, startRow] = await Promise.all([
    readWalletEvent(db, key),
    db
      .select({ attemptId: walletEvents.attemptId })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, startKey))
      .get(),
  ]);
  if (!event || Number(event.amount || 0) <= 0) return false;
  const qty = Number(event.amount);
  const round = parseFlashSaleRoundMarker(startRow?.attemptId);
  const notFinalized = orderNotFinalizedForQuotaRollback(db, orderNo);
  const hasKey = exists(
    db.select({ key: walletEvents.eventKey }).from(walletEvents).where(eq(walletEvents.eventKey, key))
  );
  const [, deleted] = await db.batch([
    db
      .update(products)
      .set({ flashSaleSold: sql`max(0, ${products.flashSaleSold} - ${qty})` })
      .where(
        and(
          eq(products.id, productId),
          hasKey,
          notFinalized,
          round.startAt !== null
            ? sql`trim(coalesce(${products.flashSaleStartAt}, '')) = ${round.startAt}`
            : undefined,
          round.endAt ? sql`trim(coalesce(${products.flashSaleEndAt}, '')) = ${round.endAt}` : undefined
        )
      ),
    db
      .delete(walletEvents)
      .where(and(inArray(walletEvents.eventKey, [key, startKey]), notFinalized))
      .returning({ key: walletEvents.eventKey }),
  ]);
  return deleted.length > 0;
}

export function listExpiredBalanceOrders(db: AppDatabase) {
  const expiredActivity = exists(
    db
      .select({ key: walletEvents.eventKey })
      .from(walletEvents)
      .where(
        and(
          or(
            sql`${walletEvents.eventKey} = json_array('balance-order-debit', ${orders.orderNo})`,
            sql`${walletEvents.eventKey} = json_array('promo-spend', ${orders.orderNo}, ${orders.userId})`
          ),
          balanceOrderExpired
        )
      )
  );
  return db
    .select({ order: orders })
    .from(orders)
    .where(and(eq(orders.status, 'processing'), expiredActivity))
    .orderBy(asc(orders.id))
    .limit(30);
}

export function expiredBalanceOrderGuard(db: AppDatabase, orderNo: string) {
  return sql`${exists(
    db
      .select({ key: walletEvents.eventKey })
      .from(walletEvents)
      .where(
        and(
          or(
            eq(walletEvents.eventKey, orderDebitKey(orderNo)),
            sql`${walletEvents.eventKey} = json_array('promo-spend', ${orderNo}, (SELECT ${orders.userId} FROM ${orders} WHERE ${orders.orderNo} = ${orderNo}))`
          ),
          balanceOrderExpired
        )
      )
  )} and ${exists(
    db
      .select({ id: orders.id })
      .from(orders)
      .where(and(eq(orders.orderNo, orderNo), eq(orders.status, 'processing')))
  )}`;
}
