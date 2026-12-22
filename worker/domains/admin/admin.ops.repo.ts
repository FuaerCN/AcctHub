import { and, asc, eq, inArray, lt, ne, sql } from 'drizzle-orm';
import {
  agents,
  agentTiers,
  agentWithdrawals,
  announcements,
  coupons,
  helpArticles,
  paymentPlugins,
  rechargeCdks,
  supportTickets,
  ticketMessages,
  users,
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

export async function createMainAnnouncementRepo(
  db: AppDatabase,
  input: { audience: string; title: string; content: string; level: string; isPinned: number }
): Promise<number> {
  const [ins] = await db
    .insert(announcements)
    .values({
      ownerAgentId: 0,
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

export async function updateMainAnnouncementRepo(
  db: AppDatabase,
  id: number,
  patch: Partial<typeof announcements.$inferInsert>
): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  await db
    .update(announcements)
    .set(patch)
    .where(and(eq(announcements.id, id), eq(announcements.ownerAgentId, 0)));
}

export async function deleteMainAnnouncementRepo(db: AppDatabase, id: number): Promise<void> {
  await db.delete(announcements).where(and(eq(announcements.id, id), eq(announcements.ownerAgentId, 0)));
}

export async function createHelpArticleRepo(
  db: AppDatabase,
  input: { category: string; title: string; content: string; sortOrder: number }
): Promise<number> {
  const [ins] = await db
    .insert(helpArticles)
    .values({
      category: input.category,
      title: input.title,
      titleEn: input.title,
      content: input.content,
      contentEn: input.content,
      sortOrder: input.sortOrder,
    })
    .returning({ id: helpArticles.id });
  return ins.id;
}

export async function updateHelpArticleRepo(
  db: AppDatabase,
  id: number,
  patch: Partial<typeof helpArticles.$inferInsert>
): Promise<void> {
  if (Object.keys(patch).length === 0) return;
  await db
    .update(helpArticles)
    .set(patch)
    .where(and(eq(helpArticles.id, id), eq(helpArticles.ownerAgentId, 0)));
}

export async function deleteHelpArticleRepo(db: AppDatabase, id: number): Promise<void> {
  await db.delete(helpArticles).where(and(eq(helpArticles.id, id), eq(helpArticles.ownerAgentId, 0)));
}

export async function findAgentByIdRepo(db: AppDatabase, agentId: number) {
  const rows = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  return rows[0] ?? null;
}

export async function findMainAgentTierByIdRepo(db: AppDatabase, tierId: number) {
  const rows = await db
    .select()
    .from(agentTiers)
    .where(and(eq(agentTiers.id, tierId), eq(agentTiers.ownerAgentId, 0)))
    .limit(1);
  return rows[0] ?? null;
}

export async function updateAgentAndCascadeFloorRepo(
  db: AppDatabase,
  agentId: number,
  patch: Partial<typeof agents.$inferInsert>
): Promise<number[]> {
  if (Object.keys(patch).length > 0) {
    await db.update(agents).set(patch).where(eq(agents.id, agentId));
  }
  if (patch.tierId !== undefined && patch.tierId !== null) {
    const [tRows, agentRows] = await Promise.all([
      db
        .select({ discountRate: agentTiers.discountRate, minRecharge: agentTiers.minRecharge })
        .from(agentTiers)
        .where(eq(agentTiers.id, patch.tierId))
        .limit(1),
      db.select({ userId: agents.userId }).from(agents).where(eq(agents.id, agentId)).limit(1),
    ]);
    const tRow = tRows[0];
    const userId = agentRows[0]?.userId;
    if (tRow) {
      if (userId && Number.isFinite(Number(tRow.minRecharge))) {
        // 管理员手动调整代理等级时，同步将累计升级费对齐至新等级门槛，确保后续补差升级金额准确
        await db
          .update(users)
          .set({ totalRecharged: Number(Number(tRow.minRecharge).toFixed(2)) })
          .where(eq(users.id, userId));
      }
      if (Number.isFinite(Number(tRow.discountRate))) {
        const floorRate = Number(Number(tRow.discountRate).toFixed(2));
        const liftedTiers = await db
          .update(agentTiers)
          .set({ discountRate: floorRate })
          .where(and(eq(agentTiers.ownerAgentId, agentId), lt(agentTiers.discountRate, floorRate)))
          .returning({ id: agentTiers.id });
        if (liftedTiers.length > 0) {
          const affected = await db
            .select({ id: agents.id })
            .from(agents)
            .where(
              inArray(
                agents.tierId,
                liftedTiers.map((r) => r.id)
              )
            );
          return affected.map((r) => r.id);
        }
      }
    }
  }
  return [];
}

export async function createMainAgentTierRepo(
  db: AppDatabase,
  values: typeof agentTiers.$inferInsert
): Promise<number> {
  const [ins] = await db.insert(agentTiers).values(values).returning({ id: agentTiers.id });
  return ins.id;
}

export async function updateMainAgentTierAndCascadeRepo(
  db: AppDatabase,
  tierId: number,
  patch: Partial<typeof agentTiers.$inferInsert>
): Promise<void> {
  if (Object.keys(patch).length > 0) {
    await db
      .update(agentTiers)
      .set(patch)
      .where(and(eq(agentTiers.id, tierId), eq(agentTiers.ownerAgentId, 0)));
  }
  if (patch.discountRate !== undefined && Number.isFinite(Number(patch.discountRate))) {
    const floorRate = Number(Number(patch.discountRate).toFixed(2));
    const boundAgents = await db.select({ id: agents.id }).from(agents).where(eq(agents.tierId, tierId));
    const agentIds = Array.from(
      new Set(boundAgents.map((a) => a.id).filter((id) => Number.isSafeInteger(id) && id > 0))
    );
    // 分片更新避免同一等级绑定大量代理时超过 Cloudflare D1 100 绑定参数上限
    const CHUNK_SIZE = 50;
    for (let i = 0; i < agentIds.length; i += CHUNK_SIZE) {
      const chunk = agentIds.slice(i, i + CHUNK_SIZE);
      await db
        .update(agentTiers)
        .set({ discountRate: floorRate })
        .where(and(inArray(agentTiers.ownerAgentId, chunk), lt(agentTiers.discountRate, floorRate)));
    }
  }
}

export async function countAgentsUsingTierRepo(db: AppDatabase, tierId: number): Promise<number> {
  const rows = await db.select({ c: sql<number>`count(*)` }).from(agents).where(eq(agents.tierId, tierId));
  return Number(rows[0]?.c || 0);
}

export async function deleteMainAgentTierRepo(db: AppDatabase, tierId: number): Promise<void> {
  await db.delete(agentTiers).where(and(eq(agentTiers.id, tierId), eq(agentTiers.ownerAgentId, 0)));
}

export async function findWithdrawalByIdRepo(db: AppDatabase, id: number) {
  const rows = await db.select().from(agentWithdrawals).where(eq(agentWithdrawals.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function findCouponByOwnerAndCodeInsensitiveRepo(
  db: AppDatabase,
  ownerAgentId: number,
  code: string
) {
  const rows = await db
    .select({ id: coupons.id })
    .from(coupons)
    .where(and(eq(coupons.ownerAgentId, ownerAgentId), sql`upper(${coupons.code}) = ${code.toUpperCase()}`))
    .limit(1);
  return rows[0] ?? null;
}

export async function createCouponRepo(
  db: AppDatabase,
  values: typeof coupons.$inferInsert
): Promise<number> {
  const [ins] = await db
    .insert(coupons)
    .values({ ...values, ownerAgentId: 0 })
    .returning({ id: coupons.id });
  return ins.id;
}

export async function updateCouponActiveRepo(
  db: AppDatabase,
  id: number,
  isActive?: number
): Promise<boolean> {
  if (isActive === undefined) {
    const existing = await db
      .select({ id: coupons.id })
      .from(coupons)
      .where(and(eq(coupons.id, id), eq(coupons.ownerAgentId, 0)))
      .limit(1);
    return existing.length > 0;
  }
  const updated = await db
    .update(coupons)
    .set({ isActive })
    .where(and(eq(coupons.id, id), eq(coupons.ownerAgentId, 0)))
    .returning({ id: coupons.id });
  return updated.length > 0;
}

export async function deleteCouponRepo(db: AppDatabase, id: number): Promise<boolean> {
  const deleted = await db
    .delete(coupons)
    .where(and(eq(coupons.id, id), eq(coupons.ownerAgentId, 0)))
    .returning({ id: coupons.id });
  return deleted.length > 0;
}

export async function insertRechargeCdksRepo(
  db: AppDatabase,
  rows: Array<{ code: string; amount: number; batchNote: string }>
): Promise<void> {
  if (rows.length === 0) return;
  await db
    .insert(rechargeCdks)
    .values(
      rows.map((r) => ({ code: r.code, amount: r.amount, status: 'available', batchNote: r.batchNote }))
    )
    .onConflictDoNothing();
}

export async function deleteAvailableCdkRepo(db: AppDatabase, id: number): Promise<void> {
  await db.delete(rechargeCdks).where(and(eq(rechargeCdks.id, id), eq(rechargeCdks.status, 'available')));
}

export async function findAdminTicketByIdRepo(db: AppDatabase, id: number) {
  const rows = await db
    .select({
      ticket: supportTickets,
      siteSlug: agents.slug,
      siteBrand: agents.brandName,
    })
    .from(supportTickets)
    .leftJoin(agents, eq(agents.id, supportTickets.siteAgentId))
    .where(eq(supportTickets.id, id))
    .limit(1);
  if (!rows[0]) return null;
  const { ticket: t, siteSlug, siteBrand } = rows[0];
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
    site_slug: siteSlug,
    site_brand: siteBrand,
  };
}

export async function listAdminTicketMessagesRepo(db: AppDatabase, ticketId: number) {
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

export async function replyAdminTicketRepo(
  db: AppDatabase,
  ticketId: number,
  content: string,
  nextStatus: string
): Promise<'updated' | 'closed_ticket' | 'in_flight_replacement' | 'conflict' | 'not_found'> {
  const isTargetActive = (ACTIVE_TICKET_STATUSES_LIST as readonly string[]).includes(nextStatus);
  const isTerminal = nextStatus === 'closed' || nextStatus === 'resolved';
  const activeGuard = isTargetActive ? buildAfterSaleActiveGuardSql() : sql`1`;
  const closeGuard = isTerminal ? buildNoInFlightReplacementGuardSql() : sql`1`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const [before] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(eq(supportTickets.id, ticketId))
      .limit(1);
    if (!before) return 'not_found';
    if (before.status === 'closed') return 'closed_ticket';

    const priorReplacementId =
      isTargetActive && before.status === 'resolved'
        ? await findCompletedTicketReplacementIdRepo(db, ticketId)
        : null;
    const stateTransitionGuard = isTargetActive
      ? before.status === 'resolved'
        ? eq(supportTickets.status, 'resolved')
        : inArray(supportTickets.status, [...ACTIVE_TICKET_STATUSES_LIST])
      : ne(supportTickets.status, 'closed');

    const [updated] = await db
      .update(supportTickets)
      .set({ status: nextStatus, updatedAt: sql`datetime('now')` })
      .where(and(eq(supportTickets.id, ticketId), stateTransitionGuard, activeGuard, closeGuard))
      .returning({ id: supportTickets.id });
    if (updated) {
      if (isTargetActive && before.status === 'resolved') {
        await archiveCompletedTicketReplacementLockRepo(db, ticketId, priorReplacementId);
      }
      await db.insert(ticketMessages).values({
        ticketId,
        senderRole: 'admin',
        senderName: '平台总控客服',
        content,
      });
      return 'updated';
    }

    const [latest] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(eq(supportTickets.id, ticketId))
      .limit(1);
    if (!latest) return 'not_found';
    if (latest.status === 'closed') return 'closed_ticket';
    if (isTargetActive && before.status !== 'resolved' && latest.status === 'resolved') {
      continue;
    }
    if (isTerminal && (await hasInFlightTicketReplacementRepo(db, ticketId))) {
      return 'in_flight_replacement';
    }
    return 'conflict';
  }
  return 'conflict';
}

export async function updateAdminTicketStatusRepo(
  db: AppDatabase,
  ticketId: number,
  status: string
): Promise<'updated' | 'not_found' | 'in_flight_replacement' | 'conflict'> {
  const isReopeningActive = (ACTIVE_TICKET_STATUSES_LIST as readonly string[]).includes(status);
  const isTerminal = status === 'closed' || status === 'resolved';
  const noAfterSaleCollision = isReopeningActive ? buildAfterSaleActiveGuardSql() : sql`1`;
  const closeGuard = isTerminal ? buildNoInFlightReplacementGuardSql() : sql`1`;

  for (let attempt = 0; attempt < 2; attempt++) {
    const [before] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(eq(supportTickets.id, ticketId))
      .limit(1);
    if (!before) return 'not_found';

    const wasClosedOrResolved = before.status === 'resolved' || before.status === 'closed';
    const priorReplacementId =
      isReopeningActive && wasClosedOrResolved
        ? await findCompletedTicketReplacementIdRepo(db, ticketId)
        : null;
    const stateTransitionGuard = isReopeningActive
      ? wasClosedOrResolved
        ? inArray(supportTickets.status, ['resolved', 'closed'])
        : inArray(supportTickets.status, [...ACTIVE_TICKET_STATUSES_LIST])
      : sql`1`;
    const [updated] = await db
      .update(supportTickets)
      .set({ status, updatedAt: sql`datetime('now')` })
      .where(and(eq(supportTickets.id, ticketId), stateTransitionGuard, noAfterSaleCollision, closeGuard))
      .returning({ id: supportTickets.id });
    if (updated) {
      if (isReopeningActive && wasClosedOrResolved) {
        await archiveCompletedTicketReplacementLockRepo(db, ticketId, priorReplacementId);
      }
      return 'updated';
    }
    const [latest] = await db
      .select({ status: supportTickets.status })
      .from(supportTickets)
      .where(eq(supportTickets.id, ticketId))
      .limit(1);
    if (!latest) return 'not_found';
    if (
      isReopeningActive &&
      !wasClosedOrResolved &&
      (latest.status === 'resolved' || latest.status === 'closed')
    ) {
      continue;
    }
    if (isTerminal && (await hasInFlightTicketReplacementRepo(db, ticketId))) {
      return 'in_flight_replacement';
    }
    return 'conflict';
  }
  return 'conflict';
}

export async function findPaymentPluginByIdRepo(db: AppDatabase, id: string) {
  const rows = await db.select().from(paymentPlugins).where(eq(paymentPlugins.id, id)).limit(1);
  return rows[0] ?? null;
}

export async function updatePaymentPluginRepo(
  db: AppDatabase,
  id: string,
  patch: { enabled?: number; configJson?: string }
): Promise<boolean> {
  if (patch.enabled === undefined && patch.configJson === undefined) {
    return (await findPaymentPluginByIdRepo(db, id)) !== null;
  }
  const updated = await db
    .update(paymentPlugins)
    .set({
      enabled: patch.enabled,
      configJson:
        patch.configJson === undefined
          ? undefined
          : sql`json_patch(CASE WHEN json_valid(${paymentPlugins.configJson}) THEN ${paymentPlugins.configJson} ELSE '{}' END, ${patch.configJson})`,
      updatedAt: sql`datetime('now')`,
    })
    .where(eq(paymentPlugins.id, id))
    .returning({ id: paymentPlugins.id });
  return updated.length > 0;
}
