import { and, desc, eq, gt, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  oauthAuthStates,
  oauthExchangeTickets,
  passwordResetCodes,
  siteSettings,
  tenantSsoTickets,
  type UserRow,
  userSessions,
  users,
} from '../../db/schema/index';
import type { AppDatabase } from '../../infra/db';

export async function findAdminTotpStateByUserIdRepo(db: AppDatabase, userId: number) {
  const [row] = await db
    .select({
      id: users.id,
      email: users.email,
      role: users.role,
      status: users.status,
      totpEnabled: users.totpEnabled,
      totpSecretEnc: users.totpSecretEnc,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);
  return row ?? null;
}

export async function enableAdminTotpRepo(
  db: AppDatabase,
  userId: number,
  encryptedSecret: string,
  enableStep?: number | null,
  preserveTokenHash?: string | null
): Promise<boolean> {
  const stepKey = `admin_totp_last_step:${userId}`;
  const enableStepKey = `admin_totp_enable_step:${userId}`;
  const lockKey = `admin_totp_lock:${userId}`;
  const updated = await db
    .update(users)
    .set({
      totpSecretEnc: encryptedSecret,
      totpEnabled: 1,
      sessionVersion: sql`${users.sessionVersion} + 1`,
    })
    .where(
      and(eq(users.id, userId), eq(users.role, 'admin'), eq(users.status, 'active'), eq(users.totpEnabled, 0))
    )
    .returning({ id: users.id, sessionVersion: users.sessionVersion });
  if (updated.length !== 1) return false;
  const nextSessionVersion = Number(updated[0].sessionVersion || 1);

  const batchOps = [
    db.delete(siteSettings).where(eq(siteSettings.key, stepKey)),
    db.delete(siteSettings).where(eq(siteSettings.key, lockKey)),
  ] as [Parameters<AppDatabase['batch']>[0][number], ...Array<Parameters<AppDatabase['batch']>[0][number]>];
  if (typeof enableStep === 'number' && Number.isFinite(enableStep)) {
    batchOps.push(
      db
        .insert(siteSettings)
        .values({ key: enableStepKey, value: String(enableStep) })
        .onConflictDoUpdate({
          target: siteSettings.key,
          set: { value: String(enableStep), updatedAt: sql`datetime('now')` },
        })
    );
  }
  const nowSec = Math.floor(Date.now() / 1000);
  if (preserveTokenHash) {
    batchOps.push(
      db
        .delete(userSessions)
        .where(
          and(
            eq(userSessions.userId, userId),
            or(ne(userSessions.tokenHash, preserveTokenHash), lte(userSessions.expiresAt, nowSec))
          )
        ),
      db
        .update(userSessions)
        .set({ sessionVersion: nextSessionVersion })
        .where(
          and(
            eq(userSessions.userId, userId),
            eq(userSessions.tokenHash, preserveTokenHash),
            gt(userSessions.expiresAt, nowSec)
          )
        )
    );
  } else {
    batchOps.push(db.delete(userSessions).where(eq(userSessions.userId, userId)));
  }
  batchOps.push(
    db.delete(tenantSsoTickets).where(eq(tenantSsoTickets.userId, userId)),
    db.delete(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, userId)),
    db.delete(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, userId)),
    db
      .delete(passwordResetCodes)
      .where(and(eq(passwordResetCodes.userId, userId), isNull(passwordResetCodes.usedAt)))
  );
  await db.batch(batchOps);
  return true;
}

export async function getAdminTotpEnableStepRepo(db: AppDatabase, userId: number): Promise<number | null> {
  const [row] = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, `admin_totp_enable_step:${userId}`))
    .limit(1);
  if (!row) return null;
  const parsed = Number.parseInt(row.value, 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export async function disableAdminTotpRepo(
  db: AppDatabase,
  userId: number,
  preserveTokenHash?: string | null
): Promise<boolean> {
  const updated = await db
    .update(users)
    .set({
      totpSecretEnc: '',
      totpEnabled: 0,
      sessionVersion: sql`${users.sessionVersion} + 1`,
    })
    .where(
      and(eq(users.id, userId), eq(users.role, 'admin'), eq(users.status, 'active'), eq(users.totpEnabled, 1))
    )
    .returning({ id: users.id, sessionVersion: users.sessionVersion });
  if (updated.length !== 1) return false;
  const nextSessionVersion = Number(updated[0].sessionVersion || 1);

  const stepKey = `admin_totp_last_step:${userId}`;
  const enableStepKey = `admin_totp_enable_step:${userId}`;
  const lockKey = `admin_totp_lock:${userId}`;
  const cleanupOps = [
    db.delete(siteSettings).where(eq(siteSettings.key, stepKey)),
    db.delete(siteSettings).where(eq(siteSettings.key, enableStepKey)),
    db.delete(siteSettings).where(eq(siteSettings.key, lockKey)),
    db.delete(tenantSsoTickets).where(eq(tenantSsoTickets.userId, userId)),
    db.delete(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, userId)),
    db.delete(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, userId)),
    db
      .delete(passwordResetCodes)
      .where(and(eq(passwordResetCodes.userId, userId), isNull(passwordResetCodes.usedAt))),
  ] as [Parameters<AppDatabase['batch']>[0][number], ...Array<Parameters<AppDatabase['batch']>[0][number]>];
  const nowSec = Math.floor(Date.now() / 1000);
  if (preserveTokenHash) {
    cleanupOps.push(
      db
        .delete(userSessions)
        .where(
          and(
            eq(userSessions.userId, userId),
            or(ne(userSessions.tokenHash, preserveTokenHash), lte(userSessions.expiresAt, nowSec))
          )
        ),
      db
        .update(userSessions)
        .set({ sessionVersion: nextSessionVersion })
        .where(
          and(
            eq(userSessions.userId, userId),
            eq(userSessions.tokenHash, preserveTokenHash),
            gt(userSessions.expiresAt, nowSec)
          )
        )
    );
  } else {
    cleanupOps.push(db.delete(userSessions).where(eq(userSessions.userId, userId)));
  }
  await db.batch(cleanupOps);
  return true;
}

interface AdminTotpLockState {
  fails: number;
  lockedUntilMs: number;
  lastFailMs?: number;
}

const ADMIN_TOTP_MAX_FAILS = 5;
const ADMIN_TOTP_LOCK_MS = 5 * 60 * 1000;

export async function getAdminTotpLockRemainingSecRepo(
  db: AppDatabase,
  userId: number,
  nowMs = Date.now()
): Promise<number> {
  const [row] = await db
    .select({ value: siteSettings.value })
    .from(siteSettings)
    .where(eq(siteSettings.key, `admin_totp_lock:${userId}`))
    .limit(1);
  if (!row?.value) return 0;
  try {
    const parsed = JSON.parse(row.value) as Partial<AdminTotpLockState>;
    const until = Number(parsed.lockedUntilMs || 0);
    return until > nowMs ? Math.ceil((until - nowMs) / 1000) : 0;
  } catch {
    return 0;
  }
}

export async function recordAdminTotpFailureRepo(
  db: AppDatabase,
  userId: number,
  nowMs = Date.now()
): Promise<{ fails: number; lockedSec: number }> {
  const key = `admin_totp_lock:${userId}`;
  const lockTargetMs = nowMs + ADMIN_TOTP_LOCK_MS;
  const staleCutoffMs = nowMs - ADMIN_TOTP_LOCK_MS;
  const initialVal = JSON.stringify({ fails: 1, lockedUntilMs: 0, lastFailMs: nowMs });
  const prevUntilExpr = sql`COALESCE(CASE WHEN json_valid(${siteSettings.value}) THEN CAST(json_extract(${siteSettings.value}, '$.lockedUntilMs') AS INTEGER) ELSE 0 END, 0)`;
  const prevLastFailExpr = sql`COALESCE(CASE WHEN json_valid(${siteSettings.value}) THEN CAST(json_extract(${siteSettings.value}, '$.lastFailMs') AS INTEGER) ELSE 0 END, 0)`;
  const prevFailsExpr = sql`COALESCE(CASE WHEN json_valid(${siteSettings.value}) THEN MAX(0, CAST(json_extract(${siteSettings.value}, '$.fails') AS INTEGER)) ELSE 0 END, 0)`;
  const windowExpiredExpr = sql`((${prevUntilExpr} > 0 AND ${prevUntilExpr} <= ${nowMs}) OR (${prevUntilExpr} = 0 AND ${prevLastFailExpr} > 0 AND ${prevLastFailExpr} <= ${staleCutoffMs}))`;
  const nextFailsExpr = sql`(CASE WHEN ${windowExpiredExpr} THEN 0 ELSE ${prevFailsExpr} END) + 1`;
  const nextLockedExpr = sql`CASE WHEN ${nextFailsExpr} >= ${ADMIN_TOTP_MAX_FAILS} THEN (CASE WHEN ${prevUntilExpr} > ${nowMs} THEN ${prevUntilExpr} ELSE ${lockTargetMs} END) ELSE 0 END`;

  const [saved] = await db
    .insert(siteSettings)
    .values({ key, value: initialVal })
    .onConflictDoUpdate({
      target: siteSettings.key,
      set: {
        value: sql`json_object('fails', ${nextFailsExpr}, 'lockedUntilMs', ${nextLockedExpr}, 'lastFailMs', ${nowMs})`,
        updatedAt: sql`datetime('now')`,
      },
    })
    .returning({ value: siteSettings.value });

  try {
    const parsed = JSON.parse(saved?.value || initialVal) as Partial<AdminTotpLockState>;
    const fails = Math.max(1, Number(parsed.fails || 1));
    const until = Number(parsed.lockedUntilMs || 0);
    return { fails, lockedSec: until > nowMs ? Math.ceil((until - nowMs) / 1000) : 0 };
  } catch {
    return { fails: 1, lockedSec: 0 };
  }
}

export async function clearAdminTotpFailuresRepo(db: AppDatabase, userId: number): Promise<void> {
  await db.delete(siteSettings).where(eq(siteSettings.key, `admin_totp_lock:${userId}`));
}

/** 原子声明单调递增的 TOTP 时间步长，阻止同一验证码在 90 秒窗口内重复登录 */
export async function claimTotpStepIfFreshRepo(
  db: AppDatabase,
  userId: number,
  step: number
): Promise<boolean> {
  const stepKey = `admin_totp_last_step:${userId}`;
  const claimed = await db
    .insert(siteSettings)
    .values({ key: stepKey, value: String(step) })
    .onConflictDoUpdate({
      target: siteSettings.key,
      set: { value: String(step), updatedAt: sql`datetime('now')` },
      setWhere: sql`CAST(${siteSettings.value} AS INTEGER) < ${step}`,
    })
    .returning({ key: siteSettings.key });
  return claimed.length === 1;
}

export async function hasRecentPasswordResetRequestRepo(
  db: AppDatabase,
  siteAgentId: number,
  email: string
): Promise<boolean> {
  const recent = await db
    .select({ id: passwordResetCodes.id })
    .from(passwordResetCodes)
    .where(
      and(
        eq(passwordResetCodes.siteAgentId, siteAgentId),
        eq(passwordResetCodes.email, email),
        sql`${passwordResetCodes.createdAt} >= datetime('now', '-60 seconds')`
      )
    )
    .limit(1);
  return recent.length > 0;
}

export async function insertPasswordResetCodeRepo(
  db: AppDatabase,
  input: { siteAgentId: number; userId: number; email: string; codeHash: string; expiresAt: string }
): Promise<void> {
  await db.insert(passwordResetCodes).values(input);
}

export async function findLatestActivePasswordResetCodeRepo(
  db: AppDatabase,
  siteAgentId: number,
  email: string
) {
  const rows = await db
    .select()
    .from(passwordResetCodes)
    .where(
      and(
        eq(passwordResetCodes.siteAgentId, siteAgentId),
        eq(passwordResetCodes.email, email),
        isNull(passwordResetCodes.usedAt),
        sql`${passwordResetCodes.expiresAt} > datetime('now')`
      )
    )
    .orderBy(desc(passwordResetCodes.id))
    .limit(1);
  return rows[0] ?? null;
}

export async function claimPasswordResetVerifyAttemptRepo(
  db: AppDatabase,
  id: number,
  maxAttempts = 5
): Promise<boolean> {
  const claimed = await db
    .update(passwordResetCodes)
    .set({ attempts: sql`${passwordResetCodes.attempts} + 1` })
    .where(
      and(
        eq(passwordResetCodes.id, id),
        isNull(passwordResetCodes.usedAt),
        lt(passwordResetCodes.attempts, maxAttempts)
      )
    )
    .returning({ attempts: passwordResetCodes.attempts });
  return claimed.length === 1;
}

export async function consumePasswordResetCodeAtomicRepo(
  db: AppDatabase,
  id: number,
  maxAttempts = 5
): Promise<boolean> {
  const consumed = await db
    .update(passwordResetCodes)
    .set({ usedAt: sql`datetime('now')` })
    .where(
      and(
        eq(passwordResetCodes.id, id),
        isNull(passwordResetCodes.usedAt),
        lte(passwordResetCodes.attempts, maxAttempts)
      )
    )
    .returning({ id: passwordResetCodes.id });
  return consumed.length === 1;
}

export async function rotateOwnPasswordAndSessionsRepo(
  db: AppDatabase,
  userId: number,
  passwordHash: string,
  expectedPasswordHash: string,
  expectedTotpEnabled?: number
): Promise<number | null> {
  const updated = await db
    .update(users)
    .set({
      passwordHash,
      sessionVersion: sql`${users.sessionVersion} + 1`,
    })
    .where(
      and(
        eq(users.id, userId),
        eq(users.status, 'active'),
        eq(users.passwordHash, expectedPasswordHash),
        expectedTotpEnabled !== undefined ? eq(users.totpEnabled, expectedTotpEnabled) : undefined
      )
    )
    .returning({ sessionVersion: users.sessionVersion });
  if (updated.length !== 1) return null;

  await db.batch([
    db.delete(userSessions).where(eq(userSessions.userId, userId)),
    db.delete(tenantSsoTickets).where(eq(tenantSsoTickets.userId, userId)),
    db.delete(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, userId)),
    db.delete(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, userId)),
    db
      .delete(passwordResetCodes)
      .where(and(eq(passwordResetCodes.userId, userId), isNull(passwordResetCodes.usedAt))),
  ]);
  return Number(updated[0].sessionVersion || 1);
}

export async function updatePasswordAndRevokeSessionsRepo(
  db: AppDatabase,
  userId: number,
  passwordHash: string,
  _legacySessionVersion?: number,
  expectedPasswordHash?: string,
  excludeAdminRole = false,
  requireActiveStatus = false,
  expectedTotpEnabled?: number
): Promise<boolean> {
  const whereCond = and(
    eq(users.id, userId),
    requireActiveStatus ? eq(users.status, 'active') : undefined,
    expectedPasswordHash !== undefined ? eq(users.passwordHash, expectedPasswordHash) : undefined,
    excludeAdminRole ? ne(users.role, 'admin') : undefined,
    expectedTotpEnabled !== undefined ? eq(users.totpEnabled, expectedTotpEnabled) : undefined
  );
  const updated = await db
    .update(users)
    .set({
      passwordHash,
      sessionVersion: sql`${users.sessionVersion} + 1`,
    })
    .where(whereCond)
    .returning({ id: users.id });
  if (updated.length !== 1) return false;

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

export async function insertTenantSsoTicketRepo(
  db: AppDatabase,
  input: {
    ticketHash: string;
    userId: number;
    targetAgentId: number;
    redirectPath: string;
    expiresAt: number;
  }
): Promise<void> {
  await db.insert(tenantSsoTickets).values(input);
}

export async function consumeTenantSsoTicketAtomicRepo(
  db: AppDatabase,
  ticketHash: string,
  targetAgentId: number,
  nowMs: number
) {
  const claimed = await db
    .update(tenantSsoTickets)
    .set({ usedAt: nowMs })
    .where(
      and(
        eq(tenantSsoTickets.ticketHash, ticketHash),
        eq(tenantSsoTickets.targetAgentId, targetAgentId),
        isNull(tenantSsoTickets.usedAt),
        gt(tenantSsoTickets.expiresAt, nowMs)
      )
    )
    .returning();
  return claimed[0] ?? null;
}

export async function purgeExpiredTenantSsoTicketsRepo(db: AppDatabase, beforeMs: number): Promise<void> {
  await db
    .delete(tenantSsoTickets)
    .where(sql`${tenantSsoTickets.expiresAt} < ${beforeMs}`)
    .catch(() => undefined);
}

export interface RotateUserSessionGuard {
  expectedRole?: string;
  expectedTotpEnabled?: number;
  requireActiveStatus?: boolean;
}

export async function rotateUserSessionRepo(
  db: AppDatabase,
  input: {
    userId: number;
    tokenHash: string;
    sessionVersion: number;
    expiresAt: number;
    now: number;
    guard?: RotateUserSessionGuard;
  }
): Promise<boolean> {
  const purgeExpired = db
    .delete(userSessions)
    .where(and(eq(userSessions.userId, input.userId), lte(userSessions.expiresAt, input.now)));
  if (!input.guard) {
    await db.batch([
      purgeExpired,
      db.insert(userSessions).values({
        tokenHash: input.tokenHash,
        userId: input.userId,
        sessionVersion: input.sessionVersion,
        expiresAt: input.expiresAt,
      }),
    ]);
    return true;
  }
  const selectGuard = db
    .select({
      tokenHash: sql<string>`${input.tokenHash}`.as('token_hash'),
      userId: users.id,
      sessionVersion: users.sessionVersion,
      expiresAt: sql<number>`${input.expiresAt}`.as('expires_at'),
    })
    .from(users)
    .where(
      and(
        eq(users.id, input.userId),
        eq(users.sessionVersion, input.sessionVersion),
        input.guard.requireActiveStatus ? eq(users.status, 'active') : undefined,
        input.guard.expectedRole !== undefined ? eq(users.role, input.guard.expectedRole) : undefined,
        input.guard.expectedTotpEnabled !== undefined
          ? eq(users.totpEnabled, input.guard.expectedTotpEnabled)
          : undefined
      )
    )
    .limit(1);
  const [, inserted] = await db.batch([
    purgeExpired,
    db.insert(userSessions).select(selectGuard).returning({ tokenHash: userSessions.tokenHash }),
  ]);
  return inserted.length === 1;
}

export async function findActiveUserSessionRepo(
  db: AppDatabase,
  tokenHash: string,
  userId: number,
  now: number
): Promise<UserRow | null> {
  const [row] = await db
    .select({ user: users })
    .from(userSessions)
    .innerJoin(users, eq(users.id, userSessions.userId))
    .where(
      and(
        eq(userSessions.tokenHash, tokenHash),
        eq(userSessions.userId, userId),
        eq(userSessions.sessionVersion, users.sessionVersion),
        gt(userSessions.expiresAt, now)
      )
    )
    .limit(1);
  return row?.user ?? null;
}

export async function deleteUserSessionByHashRepo(db: AppDatabase, tokenHash: string): Promise<void> {
  await db.delete(userSessions).where(eq(userSessions.tokenHash, tokenHash));
}
