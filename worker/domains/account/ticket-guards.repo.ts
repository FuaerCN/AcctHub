import { and, eq, inArray, sql } from 'drizzle-orm';
import { supportTickets, upstreamOrders } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

/** 尚未完成付款交付或已进入退款/终结态、不可受理账号售后换新的订单状态集合 */
export const AFTER_SALE_BLOCKED_ORDER_STATUSES_LIST = [
  'pending_payment',
  'expired',
  'cancelled',
  'refunding',
  'refunded',
  'grouping',
  'awaiting_agent_funding',
  'risk_review',
  'processing',
] as const;

/** 工单处于活跃处理中的状态集合（同一订单同时仅允许一张活跃 after_sale 工单） */
export const ACTIVE_TICKET_STATUSES_LIST = ['open', 'agent_replied', 'escalated', 'admin_replied'] as const;

/**
 * 单语句原子写锁守卫：当售后工单（category = 'after_sale' 且关联 order_no）进入或保持活跃状态时，
 * 必须在 SQLite 写事务内同时满足：
 * 1. 关联订单未处于待支付/凑团/待补扣/风控/履约锁/退款中/已退款/已取消状态；
 * 2. 关联订单不存在进行中或已成功的退款记录（order_refunds.status <> 'failed'）；
 * 3. 同一订单不存在另一张处于活跃处理状态的 after_sale 工单。
 */
export function buildAfterSaleActiveGuardSql() {
  return sql`(
    ${supportTickets.category} <> 'after_sale'
    OR ${supportTickets.orderNo} = ''
    OR (
      NOT EXISTS (
        SELECT 1 FROM orders o
        WHERE o.order_no = ${supportTickets.orderNo}
          AND o.status IN (
            'pending_payment', 'expired', 'cancelled', 'refunding', 'refunded',
            'grouping', 'awaiting_agent_funding', 'risk_review', 'processing'
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM order_refunds r
        WHERE r.order_no = ${supportTickets.orderNo} AND r.status <> 'failed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM support_tickets t2
        WHERE t2.order_no = ${supportTickets.orderNo}
          AND t2.category = 'after_sale'
          AND t2.id <> ${supportTickets.id}
          AND t2.status IN ('open', 'escalated', 'agent_replied', 'admin_replied')
      )
      AND NOT EXISTS (
        SELECT 1 FROM upstream_orders u
        WHERE u.replacement_order_no = ${supportTickets.orderNo}
          AND u.purpose = 'after_sale_replace'
          AND u.status IN ('pending', 'timeout_unknown')
          AND COALESCE(u.replacement_ticket_id, 0) <> ${supportTickets.id}
      )
    )
  )`;
}

/**
 * 单语句原子关单守卫：当工单存在在途未决的异步售后换新采购（pending / timeout_unknown）时，
 * 禁止中途关闭工单，防止上游迟到回执被迫打入 orphan 被利用于反复开关单耗尽上游余额。
 */
export function buildNoInFlightReplacementGuardSql() {
  return sql`NOT EXISTS (
    SELECT 1 FROM upstream_orders u
    WHERE u.replacement_ticket_id = ${supportTickets.id}
      AND u.purpose = 'after_sale_replace'
      AND u.status IN ('pending', 'timeout_unknown')
  )`;
}

/** 查询指定工单是否存在在途未决的异步售后换新采购单 */
export async function hasInFlightTicketReplacementRepo(db: AppDatabase, ticketId: number): Promise<boolean> {
  const [row] = await db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.replacementTicketId, ticketId),
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])
      )
    )
    .limit(1);
  return Boolean(row);
}

/** 查询指定订单是否存在在途未决的异步售后换新采购单（用于工单创建前预检与并发竞态精准提示） */
export async function hasInFlightOrderReplacementForTicketRepo(
  db: AppDatabase,
  orderNo: string
): Promise<boolean> {
  if (!orderNo) return false;
  const [row] = await db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.replacementOrderNo, orderNo),
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        inArray(upstreamOrders.status, ['pending', 'timeout_unknown'])
      )
    )
    .limit(1);
  return Boolean(row);
}

/** 在工单从 resolved / closed 重开前捕获上一处理周期占位的已完成换新单主键 ID，防止跨轮次并发误摘新锁 */
export async function findCompletedTicketReplacementIdRepo(
  db: AppDatabase,
  ticketId: number
): Promise<number | null> {
  const [row] = await db
    .select({ id: upstreamOrders.id })
    .from(upstreamOrders)
    .where(
      and(
        eq(upstreamOrders.replacementTicketId, ticketId),
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        inArray(upstreamOrders.status, ['succeeded', 'failed'])
      )
    )
    .limit(1);
  return row?.id ?? null;
}

/**
 * 当已结单（resolved / closed）工单重新进入活跃处理周期时，
 * 精确归档上一处理周期已完成（succeeded / failed）的工单唯一换新槽位锁：
 * - 传入 exactPurchaseId 时严格限定该主键记录，且要求当前工单仍处于活跃态，避免重开瞬间并发完成新一轮换卡的摘锁竞态；
 * - 保留 replacement_order_no 与 local_order_no 台账供订单总额度核算与邮件回溯，同时保持 pending / timeout_unknown / orphan 异常锁不被绕过。
 */
export async function archiveCompletedTicketReplacementLockRepo(
  db: AppDatabase,
  ticketId: number,
  exactPurchaseId?: number | null
): Promise<void> {
  if (exactPurchaseId === null) return;
  await db
    .update(upstreamOrders)
    .set({ replacementTicketId: null, updatedAt: sql`datetime('now')` })
    .where(
      and(
        exactPurchaseId !== undefined ? eq(upstreamOrders.id, exactPurchaseId) : undefined,
        eq(upstreamOrders.replacementTicketId, ticketId),
        eq(upstreamOrders.purpose, 'after_sale_replace'),
        inArray(upstreamOrders.status, ['succeeded', 'failed']),
        sql`EXISTS (
          SELECT 1 FROM support_tickets t
          WHERE t.id = ${ticketId}
            AND t.status IN ('open', 'agent_replied', 'escalated', 'admin_replied')
        )`
      )
    );
}
