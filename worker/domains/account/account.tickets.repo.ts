import { and, asc, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { orderRefunds, orders, products, supportTickets, ticketMessages } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import {
  ACTIVE_TICKET_STATUSES_LIST,
  archiveCompletedTicketReplacementLockRepo,
  buildAfterSaleActiveGuardSql,
  buildNoInFlightReplacementGuardSql,
  findCompletedTicketReplacementIdRepo,
  hasInFlightTicketReplacementRepo,
} from './ticket-guards.repo';

/** 查询会员在当前站点的全部工单及每张工单的消息条数（严格按 siteAgentId 隔离） */
export async function listMemberTickets(db: AppDatabase, userId: number, siteAgentId: number) {
  const rows = await db
    .select({
      ticket: supportTickets,
      messageCount: sql<number>`(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = ${supportTickets.id})`,
    })
    .from(supportTickets)
    .where(and(eq(supportTickets.userId, userId), eq(supportTickets.siteAgentId, siteAgentId)))
    .orderBy(desc(supportTickets.updatedAt), desc(supportTickets.id))
    .limit(50);

  return rows.map(({ ticket: t, messageCount }) => ({
    id: t.id,
    ticket_no: t.ticketNo,
    site_agent_id: t.siteAgentId,
    user_id: t.userId,
    contact_email: t.contactEmail,
    order_no: t.orderNo,
    category: t.category,
    subject: t.subject,
    status: t.status,
    escalated_to_admin: t.escalatedToAdmin,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
    message_count: Number(messageCount || 0),
  }));
}

/** 校验工单关联订单是否存在活跃处理中的售后工单 */
export async function findActiveAfterSaleTicketForOrderRepo(
  db: AppDatabase,
  _userId: number,
  siteAgentId: number,
  orderNo: string
) {
  const [row] = await db
    .select({ id: supportTickets.id, ticketNo: supportTickets.ticketNo })
    .from(supportTickets)
    .where(
      and(
        eq(supportTickets.siteAgentId, siteAgentId),
        eq(supportTickets.orderNo, orderNo),
        eq(supportTickets.category, 'after_sale'),
        inArray(supportTickets.status, ['open', 'escalated', 'agent_replied', 'admin_replied'])
      )
    )
    .limit(1);
  return row ?? null;
}

/** 校验关联订单是否存在进行中或已成功的退款记录（阻断退款期间并发提交或重开售后工单） */
export async function hasActiveOrderRefundForTicketRepo(db: AppDatabase, orderNo: string): Promise<boolean> {
  if (!orderNo) return false;
  const [row] = await db
    .select({ orderNo: orderRefunds.orderNo })
    .from(orderRefunds)
    .where(and(eq(orderRefunds.orderNo, orderNo), ne(orderRefunds.status, 'failed')))
    .limit(1);
  return Boolean(row);
}

export async function findMemberOrderForTicket(
  db: AppDatabase,
  orderNo: string,
  userId: number,
  currentSiteAgentId: number
) {
  const siteCond =
    currentSiteAgentId > 0
      ? eq(orders.agentId, currentSiteAgentId)
      : or(isNull(orders.agentId), eq(orders.agentId, 0));
  const rows = await db
    .select({
      orderNo: orders.orderNo,
      agentId: orders.agentId,
      productTitle: orders.productTitle,
      specName: orders.specName,
      status: orders.status,
      createdAt: orders.createdAt,
      deliveredAt: orders.deliveredAt,
      warrantyType: orders.warrantyType,
      warrantyDays: orders.warrantyDays,
      warrantySummary: orders.warrantySummary,
      prodWarrantyType: products.warrantyType,
      prodWarrantyDays: products.warrantyDays,
      prodWarrantySummary: products.warrantySummary,
    })
    .from(orders)
    .leftJoin(products, eq(products.id, orders.productId))
    .where(and(eq(orders.orderNo, orderNo), eq(orders.userId, userId), siteCond))
    .limit(1);
  return rows[0] ?? null;
}

export async function createSupportTicketWithFirstMessage(
  db: AppDatabase,
  input: {
    ticketNo: string;
    siteAgentId: number;
    userId: number;
    contactEmail: string;
    orderNo: string;
    category: string;
    subject: string;
    escalatedToAdmin: number;
    senderName: string;
    content: string;
  }
): Promise<number | null> {
  if (input.category === 'after_sale' && input.orderNo) {
    const siteCond =
      input.siteAgentId > 0
        ? sql`o.agent_id = ${input.siteAgentId}`
        : sql`(o.agent_id IS NULL OR o.agent_id = 0)`;
    const created = await db.get<{ id: number }>(sql`
      INSERT INTO support_tickets (
        ticket_no, site_agent_id, user_id, contact_email, order_no,
        category, subject, status, escalated_to_admin
      )
      SELECT
        ${input.ticketNo}, ${input.siteAgentId}, ${input.userId}, ${input.contactEmail}, ${input.orderNo},
        ${input.category}, ${input.subject}, 'open', ${input.escalatedToAdmin}
      WHERE EXISTS (
        SELECT 1 FROM orders o
        WHERE o.order_no = ${input.orderNo}
          AND o.user_id = ${input.userId}
          AND ${siteCond}
          AND o.status NOT IN (
            'pending_payment', 'expired', 'cancelled', 'refunding', 'refunded',
            'grouping', 'awaiting_agent_funding', 'risk_review', 'processing'
          )
      )
      AND NOT EXISTS (
        SELECT 1 FROM order_refunds r
        WHERE r.order_no = ${input.orderNo} AND r.status <> 'failed'
      )
      AND NOT EXISTS (
        SELECT 1 FROM support_tickets t
        WHERE t.order_no = ${input.orderNo}
          AND t.category = 'after_sale'
          AND t.status IN ('open', 'escalated', 'agent_replied', 'admin_replied')
      )
      AND NOT EXISTS (
        SELECT 1 FROM upstream_orders u
        WHERE u.replacement_order_no = ${input.orderNo}
          AND u.purpose = 'after_sale_replace'
          AND u.status IN ('pending', 'timeout_unknown')
      )
      RETURNING id
    `);
    if (!created) return null;
    await db.insert(ticketMessages).values({
      ticketId: created.id,
      senderRole: 'user',
      senderName: input.senderName,
      content: input.content,
    });
    return created.id;
  }

  if (input.orderNo) {
    const siteCond =
      input.siteAgentId > 0
        ? sql`o.agent_id = ${input.siteAgentId}`
        : sql`(o.agent_id IS NULL OR o.agent_id = 0)`;
    const created = await db.get<{ id: number }>(sql`
      INSERT INTO support_tickets (
        ticket_no, site_agent_id, user_id, contact_email, order_no,
        category, subject, status, escalated_to_admin
      )
      SELECT
        ${input.ticketNo}, ${input.siteAgentId}, ${input.userId}, ${input.contactEmail}, ${input.orderNo},
        ${input.category}, ${input.subject}, 'open', ${input.escalatedToAdmin}
      WHERE EXISTS (
        SELECT 1 FROM orders o
        WHERE o.order_no = ${input.orderNo}
          AND o.user_id = ${input.userId}
          AND ${siteCond}
      )
      RETURNING id
    `);
    if (!created) return null;
    await db.insert(ticketMessages).values({
      ticketId: created.id,
      senderRole: 'user',
      senderName: input.senderName,
      content: input.content,
    });
    return created.id;
  }

  const [created] = await db
    .insert(supportTickets)
    .values({
      ticketNo: input.ticketNo,
      siteAgentId: input.siteAgentId,
      userId: input.userId,
      contactEmail: input.contactEmail,
      orderNo: input.orderNo,
      category: input.category,
      subject: input.subject,
      status: 'open',
      escalatedToAdmin: input.escalatedToAdmin,
    })
    .returning({ id: supportTickets.id });

  await db.insert(ticketMessages).values({
    ticketId: created.id,
    senderRole: 'user',
    senderName: input.senderName,
    content: input.content,
  });

  return created.id;
}

export async function findMemberTicketById(
  db: AppDatabase,
  ticketId: number,
  userId: number,
  siteAgentId: number
) {
  const rows = await db
    .select()
    .from(supportTickets)
    .where(
      and(
        eq(supportTickets.id, ticketId),
        eq(supportTickets.userId, userId),
        eq(supportTickets.siteAgentId, siteAgentId)
      )
    )
    .limit(1);
  const t = rows[0];
  if (!t) return null;
  return {
    id: t.id,
    ticket_no: t.ticketNo,
    site_agent_id: t.siteAgentId,
    user_id: t.userId,
    contact_email: t.contactEmail,
    order_no: t.orderNo,
    category: t.category,
    subject: t.subject,
    status: t.status,
    escalated_to_admin: t.escalatedToAdmin,
    created_at: t.createdAt,
    updated_at: t.updatedAt,
  };
}

export async function listTicketMessages(db: AppDatabase, ticketId: number) {
  const rows = await db
    .select()
    .from(ticketMessages)
    .where(eq(ticketMessages.ticketId, ticketId))
    .orderBy(asc(ticketMessages.id));
  return rows.map((m) => ({
    id: m.id,
    ticket_id: m.ticketId,
    sender_role: m.senderRole,
    sender_name: m.senderName,
    content: m.content,
    created_at: m.createdAt,
  }));
}

export async function appendMemberTicketReply(
  db: AppDatabase,
  ticketId: number,
  userId: number,
  siteAgentId: number,
  senderName: string,
  content: string
): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const beforeRows = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(
        and(
          eq(supportTickets.id, ticketId),
          eq(supportTickets.userId, userId),
          eq(supportTickets.siteAgentId, siteAgentId)
        )
      )
      .limit(1);
    const prevStatus = beforeRows[0]?.status;
    if (!prevStatus || prevStatus === 'closed') return false;
    const priorReplacementId =
      prevStatus === 'resolved' ? await findCompletedTicketReplacementIdRepo(db, ticketId) : null;
    const stateTransitionGuard =
      prevStatus === 'resolved'
        ? eq(supportTickets.status, 'resolved')
        : inArray(supportTickets.status, [...ACTIVE_TICKET_STATUSES_LIST]);

    const [updated] = await db
      .update(supportTickets)
      .set({
        status: prevStatus === 'resolved' ? 'open' : supportTickets.status,
        updatedAt: sql`datetime('now')`,
      })
      .where(
        and(
          eq(supportTickets.id, ticketId),
          eq(supportTickets.userId, userId),
          eq(supportTickets.siteAgentId, siteAgentId),
          stateTransitionGuard,
          buildAfterSaleActiveGuardSql()
        )
      )
      .returning({ id: supportTickets.id });

    if (updated) {
      if (prevStatus === 'resolved') {
        await archiveCompletedTicketReplacementLockRepo(db, ticketId, priorReplacementId);
      }
      await db.insert(ticketMessages).values({
        ticketId,
        senderRole: 'user',
        senderName,
        content,
      });
      return true;
    }

    // 仅当工单在预读与更新之间刚从活跃态转为 resolved 时重试一次以精确捕获并归档已完成换新锁
    if (prevStatus === 'resolved') return false;
  }
  return false;
}

export async function closeMemberTicket(
  db: AppDatabase,
  ticketId: number,
  userId: number,
  siteAgentId: number
): Promise<'closed' | 'in_flight_replacement' | 'not_found'> {
  const [closed] = await db
    .update(supportTickets)
    .set({ status: 'closed', updatedAt: sql`datetime('now')` })
    .where(
      and(
        eq(supportTickets.id, ticketId),
        eq(supportTickets.userId, userId),
        eq(supportTickets.siteAgentId, siteAgentId),
        buildNoInFlightReplacementGuardSql()
      )
    )
    .returning({ id: supportTickets.id });
  if (closed) return 'closed';

  const [existsRow] = await db
    .select({ id: supportTickets.id, status: supportTickets.status })
    .from(supportTickets)
    .where(
      and(
        eq(supportTickets.id, ticketId),
        eq(supportTickets.userId, userId),
        eq(supportTickets.siteAgentId, siteAgentId)
      )
    )
    .limit(1);
  if (!existsRow) return 'not_found';
  if (existsRow.status === 'closed') return 'closed';
  if (await hasInFlightTicketReplacementRepo(db, ticketId)) {
    return 'in_flight_replacement';
  }
  const [retried] = await db
    .update(supportTickets)
    .set({ status: 'closed', updatedAt: sql`datetime('now')` })
    .where(
      and(
        eq(supportTickets.id, ticketId),
        eq(supportTickets.userId, userId),
        eq(supportTickets.siteAgentId, siteAgentId),
        buildNoInFlightReplacementGuardSql()
      )
    )
    .returning({ id: supportTickets.id });
  return retried ? 'closed' : 'in_flight_replacement';
}
