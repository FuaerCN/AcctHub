import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  gte,
  inArray,
  lt,
  ne,
  not,
  notExists,
  or,
  type SQL,
  sql,
} from 'drizzle-orm';
import {
  type GroupBuyMemberRow,
  type GroupBuySessionRow,
  groupBuyMembers,
  groupBuySessions,
  orderRefunds,
  orders,
  products,
  upstreamOrders,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import { prepareAffiliateRewardAfterOrderFinalization } from '../account/affiliate-posting.repo';
import { clearBalanceOrderStock } from '../orders/orders.balance-recovery.repo';
import { countUpstreamSaleAfterDelivery } from '../orders/orders.repo';
import { orderAbortRequested } from '../orders/orders.wallet.repo';

export * from './group-buy.refund.repo';

export async function createGroupBuySessionRepo(
  db: AppDatabase,
  row: typeof groupBuySessions.$inferInsert
): Promise<GroupBuySessionRow | null> {
  const [created] = await db.insert(groupBuySessions).values(row).onConflictDoNothing().returning();
  return created ?? null;
}

/** 开团入座原子失败（如订单已被并发中止或退款）时清理 0 人空团，严防前台暴露幽灵 0/N 场次 */
export async function deleteEmptyGroupBuySessionRepo(db: AppDatabase, sessionId: number): Promise<void> {
  const hasAnyMember = db
    .select({ id: groupBuyMembers.id })
    .from(groupBuyMembers)
    .where(eq(groupBuyMembers.sessionId, sessionId));
  await db
    .delete(groupBuySessions)
    .where(
      and(
        eq(groupBuySessions.id, sessionId),
        eq(groupBuySessions.status, 'open'),
        eq(groupBuySessions.currentSize, 0),
        notExists(hasAnyMember)
      )
    );
}

export async function findGroupBuySessionByIdRepo(
  db: AppDatabase,
  id: number
): Promise<GroupBuySessionRow | null> {
  const rows = await db.select().from(groupBuySessions).where(eq(groupBuySessions.id, id)).limit(1);
  return rows[0] ?? null;
}

/** 按拼团场次 ID 读取成交拼团单价（供上游异步延迟交付与恢复路径结算分润基数使用） */
export async function findGroupBuySessionPriceByIdRepo(
  db: AppDatabase,
  sessionId: number
): Promise<number | null> {
  const rows = await db
    .select({ groupPrice: groupBuySessions.groupPrice })
    .from(groupBuySessions)
    .where(eq(groupBuySessions.id, sessionId))
    .limit(1);
  if (!rows[0]) return null;
  const price = Number(rows[0].groupPrice);
  return Number.isFinite(price) && price > 0 ? price : null;
}

export async function findGroupBuySessionByCodeRepo(
  db: AppDatabase,
  code: string
): Promise<GroupBuySessionRow | null> {
  const rows = await db
    .select()
    .from(groupBuySessions)
    .where(eq(groupBuySessions.code, code.trim().toUpperCase()))
    .limit(1);
  return rows[0] ?? null;
}

export async function listOpenGroupBuySessionsForProductRepo(
  db: AppDatabase,
  siteAgentId: number,
  productId: number,
  nowIso: string
): Promise<GroupBuySessionRow[]> {
  return db
    .select()
    .from(groupBuySessions)
    .where(
      and(
        eq(groupBuySessions.siteAgentId, siteAgentId),
        eq(groupBuySessions.productId, productId),
        eq(groupBuySessions.status, 'open'),
        gt(groupBuySessions.currentSize, 0),
        lt(groupBuySessions.currentSize, groupBuySessions.requiredSize),
        sql`datetime(${groupBuySessions.expiresAt}) > datetime(${nowIso})`
      )
    )
    .orderBy(asc(groupBuySessions.expiresAt), desc(groupBuySessions.currentSize))
    .limit(20);
}

export async function findGroupBuyMemberByUserRepo(
  db: AppDatabase,
  sessionId: number,
  userId: number
): Promise<GroupBuyMemberRow | null> {
  const rows = await db
    .select()
    .from(groupBuyMembers)
    .where(and(eq(groupBuyMembers.sessionId, sessionId), eq(groupBuyMembers.userId, userId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function findGroupBuyMemberByOrderNoRepo(
  db: AppDatabase,
  orderNo: string
): Promise<GroupBuyMemberRow | null> {
  const rows = await db.select().from(groupBuyMembers).where(eq(groupBuyMembers.orderNo, orderNo)).limit(1);
  return rows[0] ?? null;
}

export async function listGroupBuyMembersRepo(
  db: AppDatabase,
  sessionId: number
): Promise<GroupBuyMemberRow[]> {
  return db
    .select()
    .from(groupBuyMembers)
    .where(eq(groupBuyMembers.sessionId, sessionId))
    .orderBy(asc(groupBuyMembers.id));
}

/** 单批原子入团：写入成员行、递增 current_size 并同批推进关联订单为 grouping，消除入团与锁单间的崩溃悬空窗 */
export async function joinGroupBuySessionAtomicRepo(
  db: AppDatabase,
  params: {
    sessionId: number;
    userId: number;
    orderNo: string;
    email: string;
    paidAmount: number;
    promoUsedAmount: number;
    nowIso: string;
    guard?: SQL;
    requireNonEmpty?: boolean;
  }
): Promise<{ joined: boolean; session: GroupBuySessionRow | null }> {
  const alreadyJoinedUser = db
    .select({ id: groupBuyMembers.id })
    .from(groupBuyMembers)
    .where(and(eq(groupBuyMembers.sessionId, params.sessionId), eq(groupBuyMembers.userId, params.userId)));
  const activeOrder = db
    .select({ id: orders.id })
    .from(orders)
    .where(
      and(eq(orders.orderNo, params.orderNo), inArray(orders.status, ['processing', 'paid', 'grouping']))
    );
  const insertMember = db
    .insert(groupBuyMembers)
    .select(
      db
        .select({
          id: sql<number>`NULL`.as('id'),
          sessionId: groupBuySessions.id,
          userId: sql<number>`${params.userId}`.as('user_id'),
          orderNo: sql<string>`${params.orderNo}`.as('order_no'),
          email: sql<string>`${params.email}`.as('email'),
          paidAmount: sql<number>`${params.paidAmount}`.as('paid_amount'),
          promoUsedAmount: sql<number>`${params.promoUsedAmount}`.as('promo_used_amount'),
          status: sql<string>`'paid'`.as('status'),
          createdAt: sql<string>`datetime('now')`.as('created_at'),
        })
        .from(groupBuySessions)
        .where(
          and(
            eq(groupBuySessions.id, params.sessionId),
            eq(groupBuySessions.status, 'open'),
            params.requireNonEmpty ? gt(groupBuySessions.currentSize, 0) : undefined,
            lt(groupBuySessions.currentSize, groupBuySessions.requiredSize),
            sql`datetime(${groupBuySessions.expiresAt}) > datetime(${params.nowIso})`,
            notExists(alreadyJoinedUser),
            exists(activeOrder),
            not(orderAbortRequested(db, params.orderNo)),
            params.guard
          )
        )
    )
    .onConflictDoNothing();
  const incSession = db
    .update(groupBuySessions)
    .set({ currentSize: sql`${groupBuySessions.currentSize} + 1` })
    .where(and(eq(groupBuySessions.id, params.sessionId), sql`changes() = 1`));
  const memberJoinedCond = exists(
    db
      .select({ id: groupBuyMembers.id })
      .from(groupBuyMembers)
      .where(
        and(eq(groupBuyMembers.orderNo, params.orderNo), eq(groupBuyMembers.sessionId, params.sessionId))
      )
  );
  const syncOrderGrouping = db
    .update(orders)
    .set({ status: 'grouping', groupBuySessionId: params.sessionId })
    .where(
      and(
        eq(orders.orderNo, params.orderNo),
        inArray(orders.status, ['processing', 'paid', 'grouping']),
        memberJoinedCond
      )
    );
  const [, , , memberRows, sessionRows] = await db.batch([
    insertMember,
    incSession,
    syncOrderGrouping,
    db.select().from(groupBuyMembers).where(eq(groupBuyMembers.orderNo, params.orderNo)).limit(1),
    db.select().from(groupBuySessions).where(eq(groupBuySessions.id, params.sessionId)).limit(1),
  ]);
  const member = memberRows[0];
  const session = sessionRows[0] ?? null;
  if (!member || member.sessionId !== params.sessionId || !session) {
    return { joined: false, session: null };
  }
  return { joined: true, session };
}

/** CAS 原子成团（open -> completed），防止并发最后两人同时触发重复发卡 */
export async function markGroupBuyCompletedCasRepo(
  db: AppDatabase,
  sessionId: number,
  nowIso: string
): Promise<GroupBuySessionRow | null> {
  const rows = await db
    .update(groupBuySessions)
    .set({ status: 'completed', completedAt: nowIso })
    .where(
      and(
        eq(groupBuySessions.id, sessionId),
        eq(groupBuySessions.status, 'open'),
        gte(groupBuySessions.currentSize, groupBuySessions.requiredSize)
      )
    )
    .returning();
  return rows[0] ?? null;
}

/** 扫描已超时的未满员拼团场次（含处于 expired_refunded 但仍有未退 paid 成员的断点场次；已满员 open 场次走成团补偿） */
export async function listExpiredOpenGroupBuysRepo(
  db: AppDatabase,
  nowIso: string
): Promise<GroupBuySessionRow[]> {
  return db
    .select()
    .from(groupBuySessions)
    .where(
      or(
        and(
          eq(groupBuySessions.status, 'open'),
          lt(groupBuySessions.currentSize, groupBuySessions.requiredSize),
          sql`datetime(${groupBuySessions.expiresAt}) <= datetime(${nowIso})`
        ),
        and(
          eq(groupBuySessions.status, 'expired_refunded'),
          exists(
            db
              .select({ id: groupBuyMembers.id })
              .from(groupBuyMembers)
              .where(
                and(eq(groupBuyMembers.sessionId, groupBuySessions.id), eq(groupBuyMembers.status, 'paid'))
              )
          )
        )
      )
    )
    .limit(50);
}

/** 扫描已满员待成团（open 且 current_size >= required_size）或已 completed 但仍遗留未发卡/补货待重试团员的拼团场次 */
export async function listIncompleteCompletedGroupBuysRepo(db: AppDatabase): Promise<GroupBuySessionRow[]> {
  const activeMemberRefund = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orders.orderNo), ne(orderRefunds.status, 'failed')));
  const activeMemberUpstream = db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.localOrderNo, orders.orderNo),
        inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry']),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown', 'orphan', 'succeeded'])
      )
    );
  return db
    .select()
    .from(groupBuySessions)
    .where(
      or(
        and(
          eq(groupBuySessions.status, 'open'),
          gte(groupBuySessions.currentSize, groupBuySessions.requiredSize)
        ),
        and(
          eq(groupBuySessions.status, 'completed'),
          exists(
            db
              .select({ id: groupBuyMembers.id })
              .from(groupBuyMembers)
              .innerJoin(orders, eq(orders.orderNo, groupBuyMembers.orderNo))
              .where(
                and(
                  eq(groupBuyMembers.sessionId, groupBuySessions.id),
                  eq(groupBuyMembers.status, 'paid'),
                  or(
                    inArray(orders.status, [
                      'grouping',
                      'processing',
                      'delivered',
                      'paid',
                      'upstream_pending',
                      'refunded',
                    ]),
                    and(
                      eq(orders.status, 'fulfillment_failed'),
                      notExists(activeMemberRefund),
                      notExists(activeMemberUpstream)
                    )
                  )
                )
              )
          )
        )
      )
    )
    .limit(20);
}

/** CAS 将已过截止时间且严格未满员的拼团置为 expired_refunded，严防并发压线满团被误关单 */
export async function lockExpiredGroupBuyCasRepo(
  db: AppDatabase,
  sessionId: number,
  nowIso: string
): Promise<boolean> {
  const rows = await db
    .update(groupBuySessions)
    .set({ status: 'expired_refunded' })
    .where(
      and(
        eq(groupBuySessions.id, sessionId),
        eq(groupBuySessions.status, 'open'),
        lt(groupBuySessions.currentSize, groupBuySessions.requiredSize),
        sql`datetime(${groupBuySessions.expiresAt}) <= datetime(${nowIso})`
      )
    )
    .returning({ id: groupBuySessions.id });
  return rows.length > 0;
}

export async function updateGroupBuyMemberStatusRepo(
  db: AppDatabase,
  memberId: number,
  status: 'paid' | 'fulfilled' | 'refunded'
): Promise<void> {
  await db.update(groupBuyMembers).set({ status }).where(eq(groupBuyMembers.id, memberId));
}

/** 查询商品标题（供拼团退款通知邮件使用） */
export async function findProductTitleByIdRepo(db: AppDatabase, productId: number): Promise<string> {
  const rows = await db
    .select({ title: products.title })
    .from(products)
    .where(eq(products.id, productId))
    .limit(1);
  return rows[0]?.title || '';
}

/** 将已入团订单原子绑定拼团场次并推进至 grouping */
export async function markOrderGroupingRepo(
  db: AppDatabase,
  orderNo: string,
  sessionId: number
): Promise<void> {
  await db
    .update(orders)
    .set({ status: 'grouping', groupBuySessionId: sessionId })
    .where(and(eq(orders.orderNo, orderNo), inArray(orders.status, ['processing', 'grouping'])));
}

/** 成团发卡前对单名团员订单执行 CAS 履约锁（grouping/补货后 fulfillment_failed -> processing），互斥在途退款与在途上游采购 */
export async function claimGroupBuyMemberOrderFulfillCasRepo(
  db: AppDatabase,
  orderNo: string,
  sessionId: number,
  options?: { allowFailedRetry?: boolean }
): Promise<boolean> {
  const activeRefund = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orders.orderNo), ne(orderRefunds.status, 'failed')));
  const activeUpstream = db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.localOrderNo, orders.orderNo),
        inArray(upstreamOrders.purpose, ['order_fulfill', 'manual_retry']),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown', 'orphan', 'succeeded'])
      )
    );
  const allowedStatuses = options?.allowFailedRetry ? ['grouping', 'fulfillment_failed'] : ['grouping'];
  const claimed = await db
    .update(orders)
    .set({ status: 'processing', groupBuySessionId: sessionId })
    .where(
      and(
        eq(orders.orderNo, orderNo),
        inArray(orders.status, allowedStatuses),
        or(eq(orders.groupBuySessionId, sessionId), sql`${orders.groupBuySessionId} IS NULL`),
        notExists(activeRefund),
        notExists(activeUpstream)
      )
    )
    .returning({ id: orders.id });
  return claimed.length === 1;
}

/** 成团发卡后原子更新订单状态与履约凭证，并同步记录推客待返佣及上游销量 */
export async function updateGroupBuyOrderFulfilledRepo(
  db: AppDatabase,
  orderNo: string,
  patch: Partial<typeof orders.$inferInsert>
): Promise<boolean> {
  const activeRefund = db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orders.orderNo), ne(orderRefunds.status, 'failed')));
  const finalize = db
    .update(orders)
    .set(patch)
    .where(
      and(
        eq(orders.orderNo, orderNo),
        inArray(orders.status, ['grouping', 'processing']),
        patch.status === 'fulfillment_failed' ? undefined : notExists(activeRefund)
      )
    )
    .returning({ id: orders.id });
  const rewards = await prepareAffiliateRewardAfterOrderFinalization(db, orderNo, patch.status);
  const sales =
    patch.status === 'delivered' && patch.fulfillmentSource === 'upstream'
      ? [countUpstreamSaleAfterDelivery(db, orderNo)]
      : [];
  const rows = (await db.batch([finalize, ...sales, ...rewards]))[0];
  if (rows.length === 1) {
    await clearBalanceOrderStock(db, orderNo);
    return true;
  }
  return false;
}

/** 成团订单终态 CAS 落库后补写分润佣金金额，保证仅对已交付/已支付订单入账 */
export async function updateGroupBuyOrderCommissionRepo(
  db: AppDatabase,
  orderNo: string,
  commissionAmount: number
): Promise<void> {
  if (!(commissionAmount > 0)) return;
  await db
    .update(orders)
    .set({ commissionAmount })
    .where(
      and(
        eq(orders.orderNo, orderNo),
        inArray(orders.status, ['delivered', 'paid']),
        eq(orders.commissionAmount, 0)
      )
    );
}
