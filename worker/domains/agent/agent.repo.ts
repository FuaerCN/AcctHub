import { and, asc, desc, eq, inArray, like, ne, or, sql } from 'drizzle-orm';
import type { BatchItem } from 'drizzle-orm/batch';
import {
  agentProductOverrides,
  agentProductPrices,
  agents,
  agentTiers,
  agentWithdrawals,
  commissionLedger,
  mailOutbox,
  orders,
  rechargeRecords,
  siteSettings,
  tenantDomains,
  users,
} from '../../db/schema/index';
import type { Env } from '../../env';
import type { AppDatabase } from '../../infra/db';
import type { OutboxStatus } from '../../infra/mail.outbox.repo';
import { containsInsensitiveLike } from '../../infra/sql-like';
import { mapAgentRow, mapAgentRowWithSecret, mapAgentTierRow } from '../auth/auth.repo';

export async function listAgentTiersByOwner(db: AppDatabase, ownerAgentId: number) {
  const rows = await db
    .select()
    .from(agentTiers)
    .where(eq(agentTiers.ownerAgentId, ownerAgentId))
    .orderBy(asc(agentTiers.levelRank), asc(agentTiers.minRecharge));
  return rows.map(mapAgentTierRow);
}

export async function findAgentTierByScope(
  db: AppDatabase,
  ownerAgentId: number,
  opts: { tierId?: number; tierCode?: string }
) {
  if (opts.tierId) {
    const rows = await db
      .select()
      .from(agentTiers)
      .where(and(eq(agentTiers.id, opts.tierId), eq(agentTiers.ownerAgentId, ownerAgentId)))
      .limit(1);
    return rows[0] ? mapAgentTierRow(rows[0]) : null;
  }
  if (opts.tierCode) {
    const rows = await db
      .select()
      .from(agentTiers)
      .where(and(eq(agentTiers.code, opts.tierCode), eq(agentTiers.ownerAgentId, ownerAgentId)))
      .limit(1);
    return rows[0] ? mapAgentTierRow(rows[0]) : null;
  }
  const rows = await db
    .select()
    .from(agentTiers)
    .where(eq(agentTiers.ownerAgentId, ownerAgentId))
    .orderBy(asc(agentTiers.levelRank), asc(agentTiers.minRecharge))
    .limit(1);
  return rows[0] ? mapAgentTierRow(rows[0]) : null;
}

export async function listUserRechargeRecords(db: AppDatabase, userId: number) {
  const rows = await db
    .select()
    .from(rechargeRecords)
    .where(eq(rechargeRecords.userId, userId))
    .orderBy(desc(rechargeRecords.id))
    .limit(20);
  return rows.map((r) => ({
    id: r.id,
    user_id: r.userId,
    amount: r.amount,
    payment_method: r.paymentMethod,
    unlocked_tier_name: r.unlockedTierName,
    created_at: r.createdAt,
  }));
}

export async function loadAgentWorkbenchData(db: AppDatabase, agentId: number) {
  const [recentOrdersRaw, directSubsRaw, allDownlinesCountRows, ledgerRaw, myTiers, withdrawalsRaw] =
    await Promise.all([
      db
        .select({
          id: orders.id,
          order_no: orders.orderNo,
          public_order_no: orders.publicOrderNo,
          user_id: orders.userId,
          agent_id: orders.agentId,
          tenant_slug: orders.tenantSlug,
          contact_email: orders.contactEmail,
          product_id: orders.productId,
          product_title: orders.productTitle,
          spec_id: orders.specId,
          spec_name: orders.specName,
          quantity: orders.quantity,
          unit_price: orders.unitPrice,
          total_amount: orders.totalAmount,
          discount_amount: orders.discountAmount,
          coupon_code: orders.couponCode,
          coupon_discount: orders.couponDiscount,
          commission_amount: orders.commissionAmount,
          payment_method: orders.paymentMethod,
          channel: orders.channel,
          status: orders.status,
          mail_status: sql<OutboxStatus | null>`(
            select ${mailOutbox.status} from ${mailOutbox}
            where ${mailOutbox.orderId} = ${orders.id}
              and ${mailOutbox.ownerAgentId} = ${orders.agentId}
              and ${mailOutbox.scene} in ('order_delivery', 'order_resend')
            order by ${mailOutbox.id} desc limit 1
          )`,
          created_at: orders.createdAt,
        })
        .from(orders)
        .where(eq(orders.agentId, agentId))
        .orderBy(desc(orders.id))
        .limit(30),
      db
        .select({
          id: agents.id,
          parent_agent_id: agents.parentAgentId,
          depth: agents.depth,
          slug: agents.slug,
          brand_name: agents.brandName,
          primary_domain: sql<string | null>`(
            SELECT ${tenantDomains.hostname} FROM ${tenantDomains}
            WHERE ${tenantDomains.agentId} = ${agents.id} AND ${tenantDomains.status} = 'active'
            ORDER BY ${tenantDomains.isPrimary} DESC, ${tenantDomains.id} ASC LIMIT 1
          )`,
          status: agents.status,
          tier_id: agents.tierId,
          total_revenue: agents.totalRevenue,
          total_commission: agents.totalCommission,
          created_at: agents.createdAt,
          owner_email: users.email,
          total_recharged: users.totalRecharged,
          tier_name: agentTiers.name,
          discount_rate: agentTiers.discountRate,
          sub_count: sql<number>`(SELECT COUNT(*) FROM agents d WHERE d.ancestor_path LIKE '%/' || ${agents.id} || '/%')`,
        })
        .from(agents)
        .innerJoin(users, eq(users.id, agents.userId))
        .leftJoin(agentTiers, eq(agentTiers.id, agents.tierId))
        .where(eq(agents.parentAgentId, agentId))
        .orderBy(desc(agents.id))
        .limit(100),
      db
        .select({ c: sql<number>`count(*)` })
        .from(agents)
        .where(like(agents.ancestorPath, `%/${agentId}/%`)),
      db
        .select({
          id: commissionLedger.id,
          order_no: commissionLedger.orderNo,
          beneficiary_agent_id: commissionLedger.beneficiaryAgentId,
          source_agent_id: commissionLedger.sourceAgentId,
          hop_distance: commissionLedger.hopDistance,
          reward_type: commissionLedger.rewardType,
          amount: commissionLedger.amount,
          note: commissionLedger.note,
          created_at: commissionLedger.createdAt,
          source_slug: agents.slug,
          source_brand: agents.brandName,
        })
        .from(commissionLedger)
        .leftJoin(agents, eq(agents.id, commissionLedger.sourceAgentId))
        .where(eq(commissionLedger.beneficiaryAgentId, agentId))
        .orderBy(desc(commissionLedger.id))
        .limit(40),
      listAgentTiersByOwner(db, agentId),
      db
        .select()
        .from(agentWithdrawals)
        .where(eq(agentWithdrawals.agentId, agentId))
        .orderBy(desc(agentWithdrawals.id))
        .limit(30),
    ]);

  return {
    recentOrders: recentOrdersRaw,
    directSubs: directSubsRaw,
    totalDownlineCount: Number(allDownlinesCountRows[0]?.c ?? directSubsRaw.length),
    ledger: ledgerRaw,
    myTiers,
    withdrawals: withdrawalsRaw.map(mapWithdrawalRow),
  };
}

export function mapWithdrawalRow(w: typeof agentWithdrawals.$inferSelect) {
  const amount = Number(w.amount || 0);
  const feeAmount = Number(w.feeAmount || 0);
  const hasExplicitZeroNet =
    w.netAmount === 0 &&
    (feeAmount >= amount || (w.status === 'paid' && (w.adminNote || '').includes('抵扣退款欠款')));
  const netAmount =
    w.netAmount > 0
      ? Number(w.netAmount)
      : hasExplicitZeroNet
        ? 0
        : Number(Math.max(0, amount - feeAmount).toFixed(2));
  return {
    id: w.id,
    agent_id: w.agentId,
    user_id: w.userId,
    amount,
    fee_rate: Number(w.feeRate || 0),
    fee_amount: feeAmount,
    net_amount: netAmount,
    channel: w.channel,
    account_info: w.accountInfo,
    account_name: w.accountName,
    status: w.status,
    admin_note: w.adminNote,
    created_at: w.createdAt,
    processed_at: w.processedAt,
  };
}

/** 读取主站配置的代理提现手续费比例（0–30%，默认 0%） */
export async function readAgentWithdrawalFeePct(db: AppDatabase): Promise<number> {
  const row = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, 'agent_withdrawal_fee_pct'))
    .get();
  const pct = Number(row?.value ?? 0);
  if (!Number.isFinite(pct) || pct <= 0) return 0;
  return Number(Math.min(30, pct).toFixed(2));
}

/** CAS 原子累加用户累计充值额，防止并发重复升级向上级刷开户分润 */
export async function bumpUserTotalRechargedCas(
  db: AppDatabase,
  userId: number,
  amount: number,
  expectedCurrentPaid: number
): Promise<boolean> {
  const updated = await db
    .update(users)
    .set({ totalRecharged: sql`round(COALESCE(${users.totalRecharged}, 0) + ${amount}, 2)` })
    .where(
      and(eq(users.id, userId), sql`round(COALESCE(${users.totalRecharged}, 0), 2) = ${expectedCurrentPaid}`)
    )
    .returning({ id: users.id });
  return updated.length === 1;
}

export async function findAgentByIdMapped(db: AppDatabase, agentId: number, env?: Env) {
  const rows = await db.select().from(agents).where(eq(agents.id, agentId)).limit(1);
  if (!rows[0]) return null;
  return env ? mapAgentRowWithSecret(env, rows[0]) : mapAgentRow(rows[0]);
}

export async function existsOtherAgentWithSlug(
  db: AppDatabase,
  slug: string,
  excludeAgentId?: number
): Promise<boolean> {
  const cond = excludeAgentId
    ? and(sql`lower(${agents.slug}) = ${slug.toLowerCase()}`, ne(agents.id, excludeAgentId))
    : sql`lower(${agents.slug}) = ${slug.toLowerCase()}`;
  const rows = await db.select({ id: agents.id }).from(agents).where(cond).limit(1);
  return rows.length > 0;
}

export async function updateAgentBrandRecord(
  db: AppDatabase,
  agentId: number,
  data: Partial<typeof agents.$inferInsert>
): Promise<void> {
  await db.update(agents).set(data).where(eq(agents.id, agentId));
}

export async function upsertAgentProductPriceRepo(
  db: AppDatabase,
  agentId: number,
  productId: number,
  specId: string,
  customPrice: number
): Promise<void> {
  await db
    .insert(agentProductPrices)
    .values({ agentId, productId, specId, customPrice })
    .onConflictDoUpdate({
      target: [agentProductPrices.agentId, agentProductPrices.productId, agentProductPrices.specId],
      set: { customPrice, updatedAt: sql`datetime('now')` },
    });
}

export async function deleteAgentProductPriceRepo(
  db: AppDatabase,
  agentId: number,
  productId?: number,
  specId?: string
): Promise<void> {
  if (productId !== undefined && specId !== undefined) {
    await db
      .delete(agentProductPrices)
      .where(
        and(
          eq(agentProductPrices.agentId, agentId),
          eq(agentProductPrices.productId, productId),
          eq(agentProductPrices.specId, specId)
        )
      );
    return;
  }
  await db.delete(agentProductPrices).where(eq(agentProductPrices.agentId, agentId));
}

/** 批量插入或更新分站自定义规格定价（使用 db.batch 消除 N+1 写入）。 */
export async function batchUpsertAgentProductPricesRepo(
  db: AppDatabase,
  agentId: number,
  rows: Array<{ productId: number; specId: string; customPrice: number }>
): Promise<void> {
  if (rows.length === 0) return;
  const statements: BatchItem<'sqlite'>[] = rows.map((row) =>
    db
      .insert(agentProductPrices)
      .values({ agentId, productId: row.productId, specId: row.specId, customPrice: row.customPrice })
      .onConflictDoUpdate({
        target: [agentProductPrices.agentId, agentProductPrices.productId, agentProductPrices.specId],
        set: { customPrice: row.customPrice, updatedAt: sql`datetime('now')` },
      })
  );
  // 分批控制单次 batch 语句数上限，避免超大型目录触及 D1 单批次限制
  for (let i = 0; i < statements.length; i += 100) {
    const [first, ...rest] = statements.slice(i, i + 100);
    if (first) await db.batch([first, ...rest]);
  }
}

/** 批量删除指定的分站自定义规格定价（使用 db.batch 消除 N+1 删除）。 */
export async function batchDeleteAgentProductPricesRepo(
  db: AppDatabase,
  agentId: number,
  targets: Array<{ product_id: number; spec_id: string }>
): Promise<number> {
  if (targets.length === 0) return 0;
  const statements: BatchItem<'sqlite'>[] = targets.map((t) =>
    db
      .delete(agentProductPrices)
      .where(
        and(
          eq(agentProductPrices.agentId, agentId),
          eq(agentProductPrices.productId, t.product_id),
          eq(agentProductPrices.specId, t.spec_id)
        )
      )
  );
  for (let i = 0; i < statements.length; i += 100) {
    const [first, ...rest] = statements.slice(i, i + 100);
    if (first) await db.batch([first, ...rest]);
  }
  return targets.length;
}

/** 分站独立订单检索（严格按 agent_id 租户隔离）。 */
export async function searchAgentOrdersRepo(
  db: AppDatabase,
  agentId: number,
  query: { q: string; status: string; page: number; limit: number }
) {
  const conds = [eq(orders.agentId, agentId)];
  if (query.q) {
    const searchCond = or(
      containsInsensitiveLike(orders.orderNo, query.q),
      containsInsensitiveLike(orders.publicOrderNo, query.q),
      containsInsensitiveLike(orders.contactEmail, query.q),
      containsInsensitiveLike(orders.productTitle, query.q)
    );
    if (searchCond) conds.push(searchCond);
  }
  if (query.status && query.status !== 'all') {
    conds.push(eq(orders.status, query.status));
  }

  const whereClause = and(...conds);
  const offset = (query.page - 1) * query.limit;
  const [countRows, rows] = await Promise.all([
    db.select({ c: sql<number>`count(*)` }).from(orders).where(whereClause),
    db.select().from(orders).where(whereClause).orderBy(desc(orders.id)).limit(query.limit).offset(offset),
  ]);
  return { total: Number(countRows[0]?.c || 0), rows };
}

/** 分站本店注册会员检索及本页会员订单消费统计（仅按本页 memberIds 过滤聚合，避免全站订单扫描）。 */
export async function listAgentStoreMembersRepo(
  db: AppDatabase,
  agentId: number,
  query: { q: string; page: number; limit: number }
) {
  const conds = [eq(users.siteAgentId, agentId)];
  if (query.q) {
    const searchCond = or(
      containsInsensitiveLike(users.email, query.q),
      containsInsensitiveLike(users.displayName, query.q)
    );
    if (searchCond) conds.push(searchCond);
  }
  const whereClause = and(...conds);
  const offset = (query.page - 1) * query.limit;

  const [countRows, memberRows] = await Promise.all([
    db.select({ c: sql<number>`count(*)` }).from(users).where(whereClause),
    db
      .select({
        id: users.id,
        email: users.email,
        displayName: users.displayName,
        status: users.status,
        createdAt: users.createdAt,
      })
      .from(users)
      .where(whereClause)
      .orderBy(desc(users.id))
      .limit(query.limit)
      .offset(offset),
  ]);

  const memberIds = memberRows.map((m) => m.id);
  const orderStats =
    memberIds.length > 0
      ? await db
          .select({
            userId: orders.userId,
            orderCount: sql<number>`count(*)`,
            totalSpent: sql<number>`COALESCE(SUM(CASE WHEN ${orders.status} IN ('paid','delivered','upstream_pending') THEN ${orders.totalAmount} ELSE 0 END), 0)`,
          })
          .from(orders)
          .where(and(eq(orders.agentId, agentId), inArray(orders.userId, memberIds)))
          .groupBy(orders.userId)
      : [];

  return { total: Number(countRows[0]?.c || 0), memberRows, orderStats };
}

export async function upsertAgentProductOverrideRepo(
  db: AppDatabase,
  input: {
    agentId: number;
    productId: number;
    isListed: number;
    customTitle: string | null;
    customSubtitle: string | null;
    customDetailMarkdown: string | null;
    customRiskNotice: string | null;
  }
): Promise<void> {
  await db
    .insert(agentProductOverrides)
    .values(input)
    .onConflictDoUpdate({
      target: [agentProductOverrides.agentId, agentProductOverrides.productId],
      set: {
        isListed: input.isListed,
        customTitle: input.customTitle,
        customSubtitle: input.customSubtitle,
        customDetailMarkdown: input.customDetailMarkdown,
        customRiskNotice: input.customRiskNotice,
        updatedAt: sql`datetime('now')`,
      },
    });
}

export async function resetAgentProductContentOverrideRepo(
  db: AppDatabase,
  agentId: number,
  productId: number
): Promise<void> {
  await db
    .update(agentProductOverrides)
    .set({
      customTitle: null,
      customSubtitle: null,
      customDetailMarkdown: null,
      customRiskNotice: null,
      updatedAt: sql`datetime('now')`,
    })
    .where(and(eq(agentProductOverrides.agentId, agentId), eq(agentProductOverrides.productId, productId)));
}
