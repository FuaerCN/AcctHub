import type { TenantDomainDto } from '@shared/index';
import { and, desc, eq, ne, sql } from 'drizzle-orm';
import { agents, type TenantDomainRow, tenantDomains } from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export function mapTenantDomainRow(
  row: TenantDomainRow,
  extra?: { agentSlug?: string; agentBrand?: string }
): TenantDomainDto {
  return {
    id: row.id,
    agent_id: row.agentId,
    ...(extra?.agentSlug ? { agent_slug: extra.agentSlug } : {}),
    ...(extra?.agentBrand ? { agent_brand: extra.agentBrand } : {}),
    hostname: row.hostname,
    domain_type: row.domainType as TenantDomainDto['domain_type'],
    is_primary: row.isPrimary === 1,
    auth_mode: row.authMode as TenantDomainDto['auth_mode'],
    status: row.status as TenantDomainDto['status'],
    verification_token: row.verificationToken,
    cf_hostname_id: row.cfHostnameId,
    ssl_status: row.sslStatus,
    authorized_at: row.authorizedAt,
    expires_at: row.expiresAt,
    error_message: row.errorMessage,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

export async function listAgentDomainsRepo(db: AppDatabase, agentId: number): Promise<TenantDomainRow[]> {
  return db
    .select()
    .from(tenantDomains)
    .where(eq(tenantDomains.agentId, agentId))
    .orderBy(desc(tenantDomains.isPrimary), desc(tenantDomains.id));
}

export async function findDomainByIdRepo(db: AppDatabase, domainId: number): Promise<TenantDomainRow | null> {
  const rows = await db.select().from(tenantDomains).where(eq(tenantDomains.id, domainId)).limit(1);
  return rows[0] ?? null;
}

export async function findDomainByHostnameRepo(
  db: AppDatabase,
  hostname: string
): Promise<TenantDomainRow | null> {
  const rows = await db
    .select()
    .from(tenantDomains)
    .where(sql`lower(${tenantDomains.hostname}) = ${hostname.toLowerCase()}`)
    .limit(1);
  return rows[0] ?? null;
}

export async function countAgentCustomDomainsRepo(db: AppDatabase, agentId: number): Promise<number> {
  const rows = await db
    .select({ c: sql<number>`count(*)` })
    .from(tenantDomains)
    .where(and(eq(tenantDomains.agentId, agentId), eq(tenantDomains.domainType, 'custom')));
  return Number(rows[0]?.c ?? 0);
}

/** 单语句配额 CAS 插入独立域名：消除跨外部 Cloudflare API 调用期间并发超配额绑定竞态 */
export async function insertTenantDomainWithQuotaCasRepo(
  db: AppDatabase,
  values: {
    agentId: number;
    hostname: string;
    domainType: string;
    isPrimary: number;
    authMode: string;
    status: string;
    verificationToken: string;
    cfHostnameId: string;
    sslStatus: string;
    authorizedAt: string | null;
    errorMessage: string;
  },
  maxCustomDomains: number
): Promise<TenantDomainRow | null> {
  const inserted = await db
    .insert(tenantDomains)
    .select(sql`
      SELECT
        null,
        ${values.agentId},
        ${values.hostname},
        ${values.domainType},
        ${values.isPrimary},
        ${values.authMode},
        ${values.status},
        ${values.verificationToken},
        ${values.cfHostnameId},
        ${values.sslStatus},
        null,
        ${values.authorizedAt},
        null,
        ${values.errorMessage},
        datetime('now'),
        datetime('now')
      WHERE (
        SELECT count(*) FROM ${tenantDomains}
        WHERE ${tenantDomains.agentId} = ${values.agentId}
          AND ${tenantDomains.domainType} = 'custom'
      ) < ${maxCustomDomains}
    `)
    .returning();
  return inserted[0] ?? null;
}

export async function updateTenantDomainRepo(
  db: AppDatabase,
  domainId: number,
  patch: Partial<typeof tenantDomains.$inferInsert>
): Promise<TenantDomainRow | null> {
  const [updated] = await db
    .update(tenantDomains)
    .set({ ...patch, updatedAt: sql`datetime('now')` })
    .where(eq(tenantDomains.id, domainId))
    .returning();
  return updated ?? null;
}

/** 按预期当前状态 CAS 原子更新分站域名，阻断外部 DNS/CF I/O 期间并发吊销或删库被反向覆盖复活 */
export async function updateTenantDomainByExpectedStatusCasRepo(
  db: AppDatabase,
  domainId: number,
  expectedStatus: string,
  patch: Partial<typeof tenantDomains.$inferInsert>
): Promise<TenantDomainRow | null> {
  const [updated] = await db
    .update(tenantDomains)
    .set({ ...patch, updatedAt: sql`datetime('now')` })
    .where(and(eq(tenantDomains.id, domainId), eq(tenantDomains.status, expectedStatus)))
    .returning();
  return updated ?? null;
}

/** CAS 原子更新未吊销的分站域名（可选同时阻断已过期记录，防外部 DNS/CF 网络 I/O 期间并发吊销或过期被反向覆盖复活） */
export async function updateTenantDomainNonRevokedCasRepo(
  db: AppDatabase,
  domainId: number,
  patch: Partial<typeof tenantDomains.$inferInsert>,
  opts?: { rejectExpired?: boolean }
): Promise<TenantDomainRow | null> {
  const whereCond = opts?.rejectExpired
    ? and(
        eq(tenantDomains.id, domainId),
        ne(tenantDomains.status, 'revoked'),
        ne(tenantDomains.status, 'expired'),
        sql`(${tenantDomains.expiresAt} IS NULL OR trim(${tenantDomains.expiresAt}) = '' OR datetime(${tenantDomains.expiresAt}) > datetime('now'))`
      )
    : and(eq(tenantDomains.id, domainId), ne(tenantDomains.status, 'revoked'));
  const [updated] = await db
    .update(tenantDomains)
    .set({ ...patch, updatedAt: sql`datetime('now')` })
    .where(whereCond)
    .returning();
  return updated ?? null;
}

/** 单批 CAS 原子切换分站主域名：仅当目标域名仍归属该分站、处于 active 且未过期时才切换，严防并发吊销/过期 TOCTOU 提升失效域 */
export async function setPrimaryTenantDomainRepo(
  db: AppDatabase,
  agentId: number,
  domainId: number
): Promise<boolean> {
  const [promoted] = await db.batch([
    db
      .update(tenantDomains)
      .set({ isPrimary: 1, updatedAt: sql`datetime('now')` })
      .where(
        and(
          eq(tenantDomains.id, domainId),
          eq(tenantDomains.agentId, agentId),
          eq(tenantDomains.status, 'active'),
          sql`(${tenantDomains.expiresAt} IS NULL OR trim(${tenantDomains.expiresAt}) = '' OR datetime(${tenantDomains.expiresAt}) > datetime('now'))`
        )
      )
      .returning({ id: tenantDomains.id }),
    db
      .update(tenantDomains)
      .set({ isPrimary: 0, updatedAt: sql`datetime('now')` })
      .where(and(eq(tenantDomains.agentId, agentId), ne(tenantDomains.id, domainId), sql`changes() = 1`)),
  ]);
  return promoted.length === 1;
}

/** 当原主域名被吊销或解绑且当前已无有效主域时，自动递补最新已激活且未过期的域名为主域名 */
export async function promoteFallbackActivePrimaryDomainRepo(
  db: AppDatabase,
  agentId: number
): Promise<number | null> {
  const activeRows = await db
    .select({ id: tenantDomains.id, isPrimary: tenantDomains.isPrimary })
    .from(tenantDomains)
    .where(
      sql`${tenantDomains.agentId} = ${agentId} AND ${tenantDomains.status} = 'active' AND (${tenantDomains.expiresAt} IS NULL OR trim(${tenantDomains.expiresAt}) = '' OR datetime(${tenantDomains.expiresAt}) > datetime('now'))`
    )
    .orderBy(desc(tenantDomains.id));
  if (activeRows.length === 0 || activeRows.some((r) => r.isPrimary === 1)) return null;
  const fallback = activeRows[0];
  if (fallback && (await setPrimaryTenantDomainRepo(db, agentId, fallback.id))) {
    return fallback.id;
  }
  return null;
}

/** CAS 原子删除未吊销的分站域名：在 SQL WHERE 强约束 agent_id 与 status != 'revoked'，阻断并发吊销期间自行删库绕过封禁 */
export async function deleteAgentDomainNonRevokedCasRepo(
  db: AppDatabase,
  agentId: number,
  domainId: number
): Promise<boolean> {
  const deleted = await db
    .delete(tenantDomains)
    .where(
      and(
        eq(tenantDomains.id, domainId),
        eq(tenantDomains.agentId, agentId),
        ne(tenantDomains.status, 'revoked')
      )
    )
    .returning({ id: tenantDomains.id });
  return deleted.length === 1;
}

/** 查询所有分站自定义域名主机名（含已吊销记录，防全局 SaaS 主站/泛子域策略与 tenant_domains 优先拦截规则冲突黑洞） */
export async function listActiveOrPendingCustomDomainHostnamesRepo(db: AppDatabase): Promise<string[]> {
  const rows = await db
    .select({ hostname: tenantDomains.hostname })
    .from(tenantDomains)
    .where(eq(tenantDomains.domainType, 'custom'));
  return rows.map((r) => r.hostname.toLowerCase());
}

export async function listAdminDomainsRepo(db: AppDatabase, statusFilter?: string) {
  const query = db
    .select({
      domain: tenantDomains,
      agentSlug: agents.slug,
      agentBrand: agents.brandName,
    })
    .from(tenantDomains)
    .innerJoin(agents, eq(agents.id, tenantDomains.agentId));

  const rows = statusFilter
    ? await query.where(eq(tenantDomains.status, statusFilter)).orderBy(desc(tenantDomains.id)).limit(200)
    : await query.orderBy(desc(tenantDomains.id)).limit(200);

  return rows.map((r) => mapTenantDomainRow(r.domain, { agentSlug: r.agentSlug, agentBrand: r.agentBrand }));
}
