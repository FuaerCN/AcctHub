import { and, asc, desc, eq, inArray, ne, sql } from 'drizzle-orm';
import {
  agents,
  announcements,
  coupons,
  helpArticles,
  orders,
  products,
  siteSettings,
  supportTickets,
  ticketMessages,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';
import {
  ACTIVE_TICKET_STATUSES_LIST,
  archiveCompletedTicketReplacementLockRepo,
  buildAfterSaleActiveGuardSql,
  buildNoInFlightReplacementGuardSql,
  findCompletedTicketReplacementIdRepo,
  hasInFlightTicketReplacementRepo,
} from '../account/ticket-guards.repo';

/** 加载分站自身公告、直属上级渠道通知与弹窗配置 */
export async function loadAgentNoticeSettingsData(db: AppDatabase, agentId: number, parentAgentId: number) {
  const [myAnnouncements, upstreamNotices] = await Promise.all([
    db
      .select()
      .from(announcements)
      .where(eq(announcements.ownerAgentId, agentId))
      .orderBy(desc(announcements.isPinned), desc(announcements.id)),
    db
      .select()
      .from(announcements)
      .where(
        and(
          eq(announcements.isActive, 1),
          eq(announcements.ownerAgentId, parentAgentId),
          eq(announcements.audience, 'direct_downlines')
        )
      )
      .orderBy(desc(announcements.isPinned), desc(announcements.id))
      .limit(30),
  ]);

  let upstreamSettingsMap: Record<string, string> = {};
  let parentAgentPopupRow: typeof agents.$inferSelect | null = null;
  if (parentAgentId === 0) {
    const sRows = await db
      .select({ key: siteSettings.key, value: siteSettings.value })
      .from(siteSettings)
      .where(
        inArray(siteSettings.key, [
          'brand_name',
          'downline_popup_enabled',
          'downline_popup_title',
          'downline_popup_content',
          'downline_popup_frequency',
          'downline_popup_version',
        ])
      );
    upstreamSettingsMap = Object.fromEntries(sRows.map((r) => [r.key, r.value]));
  } else {
    const pRows = await db.select().from(agents).where(eq(agents.id, parentAgentId)).limit(1);
    parentAgentPopupRow = pRows[0] ?? null;
  }

  const mapAnn = (a: typeof announcements.$inferSelect) => ({
    id: a.id,
    owner_agent_id: a.ownerAgentId,
    audience: a.audience,
    title: a.title,
    title_en: a.titleEn,
    content: a.content,
    content_en: a.contentEn,
    translations_json: a.translationsJson,
    level: a.level,
    is_pinned: a.isPinned,
    is_active: a.isActive,
    created_at: a.createdAt,
  });

  return {
    myAnnouncements: myAnnouncements.map(mapAnn),
    upstreamNotices: upstreamNotices.map(mapAnn),
    upstreamSettingsMap,
    parentAgentPopupRow,
  };
}

export async function createAgentAnnouncementRepo(
  db: AppDatabase,
  input: {
    ownerAgentId: number;
    audience: string;
    title: string;
    content: string;
    level: string;
    isPinned: number;
  }
): Promise<number> {
  const [ins] = await db
    .insert(announcements)
    .values({
      ownerAgentId: input.ownerAgentId,
      audience: input.audience,
      title: input.title,
      titleEn: input.title,
      content: input.content,
      contentEn: input.content,
      level: input.level,
      isPinned: input.isPinned,
    })
    .returning({ id: announcements.id });
  return ins.id;
}

export async function updateAgentAnnouncementRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId: number,
  patch: Partial<typeof announcements.$inferInsert>
): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  await db
    .update(announcements)
    .set(patch)
    .where(and(eq(announcements.id, id), eq(announcements.ownerAgentId, ownerAgentId)));
}

export async function deleteAgentAnnouncementRepo(
  db: AppDatabase,
  id: number,
  ownerAgentId: number
): Promise<void> {
  await db
    .delete(announcements)
    .where(and(eq(announcements.id, id), eq(announcements.ownerAgentId, ownerAgentId)));
}

export async function findAgentOrderWithProductWarranty(db: AppDatabase, orderNo: string, agentId: number) {
  const rows = await db
    .select({
      order: orders,
      prodWarrantyType: products.warrantyType,
      prodWarrantyDays: products.warrantyDays,
      prodWarrantySummary: products.warrantySummary,
    })
    .from(orders)
    .leftJoin(products, eq(products.id, orders.productId))
    .where(and(eq(orders.orderNo, orderNo), eq(orders.agentId, agentId)))
    .limit(1);
  return rows[0] ?? null;
}

export async function listAgentTicketsRepo(db: AppDatabase, agentId: number) {
  const rows = await db
    .select({
      ticket: supportTickets,
      messageCount: sql<number>`(SELECT COUNT(*) FROM ticket_messages m WHERE m.ticket_id = ${supportTickets.id})`,
      lastMessageId: sql<number>`COALESCE((SELECT MAX(m.id) FROM ticket_messages m WHERE m.ticket_id = ${supportTickets.id}), 0)`,
      lastSenderRole: sql<string | null>`(
        SELECT m.sender_role FROM ticket_messages m
        WHERE m.ticket_id = ${supportTickets.id} AND m.sender_role <> 'system'
        ORDER BY m.id DESC LIMIT 1
      )`,
    })
    .from(supportTickets)
    .where(eq(supportTickets.siteAgentId, agentId))
    .orderBy(
      sql`CASE WHEN ${supportTickets.status} IN ('open', 'escalated') THEN 0 ELSE 1 END`,
      desc(supportTickets.updatedAt)
    )
    .limit(60);

  return rows.map(({ ticket: t, messageCount, lastMessageId, lastSenderRole }) => ({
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
    last_message_id: Number(lastMessageId || 0),
    last_sender_role: lastSenderRole || null,
  }));
}

export async function findAgentTicketByIdRepo(db: AppDatabase, ticketId: number, agentId: number) {
  const rows = await db
    .select()
    .from(supportTickets)
    .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.siteAgentId, agentId)))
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

export async function replyAgentTicketRepo(
  db: AppDatabase,
  ticketId: number,
  agentId: number,
  senderName: string,
  content: string,
  nextStatus: string
): Promise<{
  outcome: 'updated' | 'closed_ticket' | 'in_flight_replacement' | 'conflict' | 'not_found';
  status: string;
}> {
  const activeGuard = nextStatus === 'agent_replied' ? buildAfterSaleActiveGuardSql() : sql`1`;
  const terminalGuard =
    nextStatus === 'resolved' || nextStatus === 'closed' ? buildNoInFlightReplacementGuardSql() : sql`1`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const [before] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.siteAgentId, agentId)))
      .limit(1);
    if (!before) return { outcome: 'not_found', status: nextStatus };
    if (before.status === 'closed') return { outcome: 'closed_ticket', status: 'closed' };

    const priorReplacementId =
      nextStatus === 'agent_replied' && before.status === 'resolved'
        ? await findCompletedTicketReplacementIdRepo(db, ticketId)
        : null;
    const stateTransitionGuard =
      nextStatus === 'agent_replied'
        ? before.status === 'resolved'
          ? eq(supportTickets.status, 'resolved')
          : inArray(supportTickets.status, [...ACTIVE_TICKET_STATUSES_LIST])
        : ne(supportTickets.status, 'closed');
    const [updated] = await db
      .update(supportTickets)
      .set({
        status:
          nextStatus === 'agent_replied'
            ? sql`CASE WHEN ${supportTickets.status} = 'escalated' THEN 'escalated' ELSE 'agent_replied' END`
            : nextStatus,
        updatedAt: sql`datetime('now')`,
      })
      .where(
        and(
          eq(supportTickets.id, ticketId),
          eq(supportTickets.siteAgentId, agentId),
          stateTransitionGuard,
          activeGuard,
          terminalGuard
        )
      )
      .returning({ id: supportTickets.id, status: supportTickets.status });
    if (updated) {
      if (nextStatus === 'agent_replied' && before.status === 'resolved') {
        await archiveCompletedTicketReplacementLockRepo(db, ticketId, priorReplacementId);
      }
      await db.insert(ticketMessages).values({
        ticketId,
        senderRole: 'agent',
        senderName,
        content,
      });
      return { outcome: 'updated', status: updated.status };
    }
    const [latest] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.siteAgentId, agentId)))
      .limit(1);
    if (!latest) return { outcome: 'not_found', status: nextStatus };
    if (latest.status === 'closed') return { outcome: 'closed_ticket', status: 'closed' };
    if (nextStatus === 'agent_replied' && before.status !== 'resolved' && latest.status === 'resolved') {
      continue;
    }
    if (
      (nextStatus === 'resolved' || nextStatus === 'closed') &&
      (await hasInFlightTicketReplacementRepo(db, ticketId))
    ) {
      return { outcome: 'in_flight_replacement', status: latest.status };
    }
    return { outcome: 'conflict', status: latest.status };
  }
  return { outcome: 'conflict', status: nextStatus };
}

export async function escalateAgentTicketRepo(
  db: AppDatabase,
  ticketId: number,
  agentId: number,
  note: string
): Promise<'escalated' | 'already_escalated' | 'closed_ticket' | 'conflict' | 'not_found'> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const [before] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.siteAgentId, agentId)))
      .limit(1);
    if (!before) return 'not_found';
    if (before.status === 'closed') return 'closed_ticket';
    if (before.status === 'escalated') return 'already_escalated';
    const priorReplacementId =
      before.status === 'resolved' ? await findCompletedTicketReplacementIdRepo(db, ticketId) : null;

    const escalateFromGuard =
      before.status === 'resolved'
        ? eq(supportTickets.status, 'resolved')
        : inArray(supportTickets.status, ['open', 'agent_replied', 'admin_replied']);
    const [updated] = await db
      .update(supportTickets)
      .set({ escalatedToAdmin: 1, status: 'escalated', updatedAt: sql`datetime('now')` })
      .where(
        and(
          eq(supportTickets.id, ticketId),
          eq(supportTickets.siteAgentId, agentId),
          escalateFromGuard,
          buildAfterSaleActiveGuardSql()
        )
      )
      .returning({ id: supportTickets.id });
    if (updated) {
      if (before.status === 'resolved') {
        await archiveCompletedTicketReplacementLockRepo(db, ticketId, priorReplacementId);
      }
      await db.insert(ticketMessages).values({
        ticketId,
        senderRole: 'system',
        senderName: '系统流转',
        content: note,
      });
      return 'escalated';
    }
    const [latest] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(and(eq(supportTickets.id, ticketId), eq(supportTickets.siteAgentId, agentId)))
      .limit(1);
    if (!latest) return 'not_found';
    if (latest.status === 'closed') return 'closed_ticket';
    if (latest.status === 'escalated') return 'already_escalated';
    if (before.status !== 'resolved' && latest.status === 'resolved') {
      continue;
    }
    return 'conflict';
  }
  return 'conflict';
}

/** 列出分站专属优惠券（按 owner_agent_id 严格隔离）。 */
export async function listAgentCouponsRepo(db: AppDatabase, agentId: number) {
  return db
    .select()
    .from(coupons)
    .where(eq(coupons.ownerAgentId, agentId))
    .orderBy(desc(coupons.id))
    .limit(100);
}

/** 创建分站专属优惠券。 */
export async function createAgentCouponRepo(
  db: AppDatabase,
  input: {
    ownerAgentId: number;
    code: string;
    name: string;
    discountType: string;
    discountValue: number;
    minOrderAmount: number;
    maxUses: number;
    expiresAt: string | null;
  }
): Promise<number> {
  const [ins] = await db
    .insert(coupons)
    .values({ ...input, isActive: 1 })
    .returning({ id: coupons.id });
  return ins.id;
}

/** 启停分站专属优惠券。 */
export async function toggleAgentCouponRepo(
  db: AppDatabase,
  id: number,
  agentId: number,
  isActive: boolean
): Promise<boolean> {
  const updated = await db
    .update(coupons)
    .set({ isActive: isActive ? 1 : 0 })
    .where(and(eq(coupons.id, id), eq(coupons.ownerAgentId, agentId)))
    .returning({ id: coupons.id });
  return updated.length > 0;
}

/** 按分站与大小写无关券码查询是否已存在同名优惠券。 */
export async function findAgentCouponByCodeInsensitiveRepo(db: AppDatabase, agentId: number, code: string) {
  const rows = await db
    .select({ id: coupons.id })
    .from(coupons)
    .where(and(eq(coupons.ownerAgentId, agentId), sql`upper(${coupons.code}) = ${code.toUpperCase()}`))
    .limit(1);
  return rows[0] ?? null;
}

/** 删除分站专属优惠券（严格校验 owner_agent_id 归属）。 */
export async function deleteAgentCouponRepo(db: AppDatabase, id: number, agentId: number): Promise<boolean> {
  const deleted = await db
    .delete(coupons)
    .where(and(eq(coupons.id, id), eq(coupons.ownerAgentId, agentId)))
    .returning({ id: coupons.id });
  return deleted.length > 0;
}

/** 列出分站专属帮助文章。 */
export async function listAgentHelpArticlesRepo(db: AppDatabase, agentId: number) {
  return db
    .select()
    .from(helpArticles)
    .where(eq(helpArticles.ownerAgentId, agentId))
    .orderBy(asc(helpArticles.sortOrder), asc(helpArticles.id));
}

/** 新建分站专属帮助文章。 */
export async function createAgentHelpArticleRepo(
  db: AppDatabase,
  input: {
    ownerAgentId: number;
    category: string;
    title: string;
    titleEn: string;
    content: string;
    contentEn: string;
    sortOrder: number;
    isActive: number;
  }
): Promise<number> {
  const [ins] = await db.insert(helpArticles).values(input).returning({ id: helpArticles.id });
  return ins.id;
}

/** 检查分站帮助文章是否存在且归属本分站。 */
export async function findAgentHelpArticleByIdRepo(
  db: AppDatabase,
  id: number,
  agentId: number
): Promise<number | null> {
  const [row] = await db
    .select({ id: helpArticles.id })
    .from(helpArticles)
    .where(and(eq(helpArticles.id, id), eq(helpArticles.ownerAgentId, agentId)))
    .limit(1);
  return row?.id ?? null;
}

/** 更新分站帮助文章（空 patch 时仅校验归属存在性，避免拼出无效 UPDATE SQL）。 */
export async function updateAgentHelpArticleRepo(
  db: AppDatabase,
  id: number,
  agentId: number,
  patch: Partial<typeof helpArticles.$inferInsert>
): Promise<boolean> {
  if (Object.keys(patch).length === 0) {
    return (await findAgentHelpArticleByIdRepo(db, id, agentId)) !== null;
  }
  const updated = await db
    .update(helpArticles)
    .set(patch)
    .where(and(eq(helpArticles.id, id), eq(helpArticles.ownerAgentId, agentId)))
    .returning({ id: helpArticles.id });
  return updated.length > 0;
}

/** 删除分站帮助文章。 */
export async function deleteAgentHelpArticleRepo(
  db: AppDatabase,
  id: number,
  agentId: number
): Promise<void> {
  await db.delete(helpArticles).where(and(eq(helpArticles.id, id), eq(helpArticles.ownerAgentId, agentId)));
}
