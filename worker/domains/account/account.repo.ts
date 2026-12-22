import { RECOGNIZED_ORDER_STATUSES } from '@shared/domain/order-finance';
import { parseMinTopupAmount } from '@shared/domain/payment-plugin-settings';
import { and, desc, eq, gte, inArray, isNull, notInArray, or, sql } from 'drizzle-orm';
import {
  oauthAuthStates,
  oauthExchangeTickets,
  orders,
  passwordResetCodes,
  paymentPlugins,
  products,
  rechargeCdks,
  supportTickets,
  tenantSsoTickets,
  userLoginLogs,
  userSessions,
  users,
  userTotpVault,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export {
  appendMemberTicketReply,
  closeMemberTicket,
  createSupportTicketWithFirstMessage,
  findActiveAfterSaleTicketForOrderRepo,
  findMemberOrderForTicket,
  findMemberTicketById,
  hasActiveOrderRefundForTicketRepo,
  listMemberTickets,
  listTicketMessages,
} from './account.tickets.repo';

export {
  countUserTotpVaultRecordsRepo,
  deleteUserTotpVaultRecord,
  insertUserTotpVaultRecord,
  insertUserTotpVaultRecordsBatch,
  listUserTotpVaultRecords,
  MAX_USER_TOTP_VAULT_ITEMS,
} from './totp-vault.repo';

/** 读取后台余额插件配置的正式最低充值金额 (CNY) */
export async function getConfiguredMinTopupAmountRepo(db: AppDatabase): Promise<number> {
  const rows = await db
    .select({ configJson: paymentPlugins.configJson })
    .from(paymentPlugins)
    .where(eq(paymentPlugins.id, 'balance'))
    .limit(1);
  return parseMinTopupAmount(rows[0]?.configJson);
}

function buildOrderSiteCondition(siteAgentId: number) {
  return siteAgentId > 0
    ? eq(orders.agentId, siteAgentId)
    : or(isNull(orders.agentId), eq(orders.agentId, 0));
}

/** 汇总会员在当前站点租户下的本月消费、订单总数、进行中工单数与 2FA 条目数 */
export async function loadAccountSummaryStats(
  db: AppDatabase,
  userId: number,
  monthIso: string,
  siteAgentId = 0
) {
  const orderSiteCond = buildOrderSiteCondition(siteAgentId);
  const [monthSpendRows, totalOrderRows, openTicketRows, vaultCountRows] = await Promise.all([
    db
      .select({ total: sql<number>`COALESCE(SUM(${orders.totalAmount}), 0)` })
      .from(orders)
      .where(
        and(
          eq(orders.userId, userId),
          orderSiteCond,
          inArray(orders.status, RECOGNIZED_ORDER_STATUSES),
          gte(orders.createdAt, monthIso)
        )
      ),
    db
      .select({ c: sql<number>`count(*)` })
      .from(orders)
      .where(and(eq(orders.userId, userId), orderSiteCond)),
    db
      .select({ c: sql<number>`count(*)` })
      .from(supportTickets)
      .where(
        and(
          eq(supportTickets.userId, userId),
          eq(supportTickets.siteAgentId, siteAgentId),
          notInArray(supportTickets.status, ['resolved', 'closed'])
        )
      ),
    db.select({ c: sql<number>`count(*)` }).from(userTotpVault).where(eq(userTotpVault.userId, userId)),
  ]);

  return {
    monthlySpend: Number(Number(monthSpendRows[0]?.total ?? 0).toFixed(2)),
    totalOrders: Number(totalOrderRows[0]?.c ?? 0),
    openTickets: Number(openTicketRows[0]?.c ?? 0),
    totpCount: Number(vaultCountRows[0]?.c ?? 0),
  };
}

/** 按 userId + siteAgentId 严格隔离查询会员在当前站点的订单列表（关联商品质保字段） */
export async function listMemberOrdersWithWarranty(
  db: AppDatabase,
  userId: number,
  limit: number,
  siteAgentId = 0
) {
  return db
    .select({
      order: orders,
      prodWarrantyType: products.warrantyType,
      prodWarrantyDays: products.warrantyDays,
      prodWarrantySummary: products.warrantySummary,
    })
    .from(orders)
    .leftJoin(products, eq(products.id, orders.productId))
    .where(and(eq(orders.userId, userId), buildOrderSiteCondition(siteAgentId)))
    .orderBy(desc(orders.id))
    .limit(limit);
}

/** 按兑换码查询充值 CDK（优先精确匹配唯一索引，兜底兼容历史大小写夹具） */
export async function findRechargeCdkByCode(db: AppDatabase, code: string) {
  const upperCode = code.toUpperCase();
  const [exact] = await db.select().from(rechargeCdks).where(eq(rechargeCdks.code, upperCode)).limit(1);
  if (exact) return exact;
  const rows = await db
    .select()
    .from(rechargeCdks)
    .where(sql`upper(${rechargeCdks.code}) = ${upperCode}`)
    .limit(1);
  return rows[0] ?? null;
}

export async function listUserLoginLogs(db: AppDatabase, userId: number) {
  const rows = await db
    .select({
      id: userLoginLogs.id,
      ip: userLoginLogs.ip,
      user_agent: userLoginLogs.userAgent,
      created_at: userLoginLogs.createdAt,
    })
    .from(userLoginLogs)
    .where(eq(userLoginLogs.userId, userId))
    .orderBy(desc(userLoginLogs.id))
    .limit(15);
  return rows;
}

export async function updateUserDisplayName(
  db: AppDatabase,
  userId: number,
  displayName: string
): Promise<void> {
  await db.update(users).set({ displayName }).where(eq(users.id, userId));
}

export async function findUserPasswordHash(db: AppDatabase, userId: number): Promise<string | null> {
  const rows = await db
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return rows[0]?.passwordHash ?? null;
}

export async function updateUserPasswordHash(
  db: AppDatabase,
  userId: number,
  previousHash: string,
  passwordHash: string,
  expectedTotpEnabled?: number
): Promise<boolean> {
  const [updated] = await db
    .update(users)
    .set({ passwordHash, sessionVersion: sql`${users.sessionVersion} + 1` })
    .where(
      and(
        eq(users.id, userId),
        eq(users.status, 'active'),
        eq(users.passwordHash, previousHash),
        expectedTotpEnabled !== undefined ? eq(users.totpEnabled, expectedTotpEnabled) : undefined
      )
    )
    .returning({ id: users.id });
  if (!updated) return false;
  await db.batch([
    db.delete(userSessions).where(eq(userSessions.userId, userId)),
    db.delete(tenantSsoTickets).where(eq(tenantSsoTickets.userId, userId)),
    db.delete(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, userId)),
    db.delete(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, userId)),
    db
      .delete(passwordResetCodes)
      .where(and(eq(passwordResetCodes.userId, userId), isNull(passwordResetCodes.usedAt))),
  ]);
  return true;
}
