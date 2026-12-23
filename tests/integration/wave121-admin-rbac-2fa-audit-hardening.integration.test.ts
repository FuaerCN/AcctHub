import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminAuditLogs, users } from '../../worker/db/schema/index';
import { updateUserPasswordHash } from '../../worker/domains/account/account.repo';
import {
  enableAdminTotpRepo,
  rotateOwnPasswordAndSessionsRepo,
  updatePasswordAndRevokeSessionsRepo,
} from '../../worker/domains/auth/auth.security.repo';
import { recordAdminAudit } from '../../worker/infra/audit';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 121：管理端 RBAC、2FA 并发改密 CAS 与审计脱敏加固', () => {
  let ctx: TestAppContext;
  let adminUser: typeof users.$inferSelect;
  let origHash: string;

  beforeEach(async () => {
    ctx = await createTestApp();
    origHash = await hashPassword('AdminOrig#2026!');
    const [created] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w121-admin@example.test',
        displayName: 'W121 Admin',
        passwordHash: origHash,
        role: 'admin',
        status: 'active',
        totpEnabled: 0,
        totpSecretEnc: '',
        sessionVersion: 1,
      })
      .returning();
    adminUser = created;
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 管理员自主改密 (rotateOwnPasswordAndSessionsRepo) 在并发开启 2FA 后必须被 expectedTotpEnabled CAS 拦截', async () => {
    // 模拟管理员并发开启 2FA（totpEnabled: 0 -> 1）
    const encSecret = await encryptSecret(ctx.env, 'JBSWY3DPEHPK3PXP', `admin-totp:${adminUser.id}`);
    const enabled = await enableAdminTotpRepo(ctx.db, adminUser.id, encSecret, 1000, null);
    expect(enabled).toBe(true);

    // 竞态请求携带旧快照 expectedTotpEnabled = 0 尝试绕过 2FA 改密
    const attackerHash = await hashPassword('AttackerNew#2026!');
    const nextVersion = await rotateOwnPasswordAndSessionsRepo(
      ctx.db,
      adminUser.id,
      attackerHash,
      origHash,
      0
    );
    expect(nextVersion).toBeNull();

    const [afterRow] = await ctx.db.select().from(users).where(eq(users.id, adminUser.id));
    expect(afterRow?.passwordHash).toBe(origHash);
    expect(afterRow?.totpEnabled).toBe(1);
  });

  it('2. 管理员邮箱重置密码 (updatePasswordAndRevokeSessionsRepo) 在并发开启 2FA 后必须被 expectedTotpEnabled CAS 拦截', async () => {
    const encSecret = await encryptSecret(ctx.env, 'JBSWY3DPEHPK3PXP', `admin-totp:${adminUser.id}`);
    expect(await enableAdminTotpRepo(ctx.db, adminUser.id, encSecret, 1001, null)).toBe(true);

    const attackerHash = await hashPassword('ResetBypass#2026!');
    const rotated = await updatePasswordAndRevokeSessionsRepo(
      ctx.db,
      adminUser.id,
      attackerHash,
      undefined,
      undefined,
      false,
      true,
      0
    );
    expect(rotated).toBe(false);

    const [afterRow] = await ctx.db.select().from(users).where(eq(users.id, adminUser.id));
    expect(afterRow?.passwordHash).toBe(origHash);
  });

  it('3. 账户安全中心改密 (updateUserPasswordHash) 在并发开启 2FA 后必须被 expectedTotpEnabled CAS 拦截，且匹配新态时正常通过', async () => {
    const encSecret = await encryptSecret(ctx.env, 'JBSWY3DPEHPK3PXP', `admin-totp:${adminUser.id}`);
    expect(await enableAdminTotpRepo(ctx.db, adminUser.id, encSecret, 1002, null)).toBe(true);

    const attackerHash = await hashPassword('AccountBypass#2026!');
    const blocked = await updateUserPasswordHash(ctx.db, adminUser.id, origHash, attackerHash, 0);
    expect(blocked).toBe(false);

    const legitHash = await hashPassword('LegitVerified#2026!');
    const allowed = await updateUserPasswordHash(ctx.db, adminUser.id, origHash, legitHash, 1);
    expect(allowed).toBe(true);

    const [afterRow] = await ctx.db.select().from(users).where(eq(users.id, adminUser.id));
    expect(afterRow?.passwordHash).toBe(legitHash);
  });

  it('4. 审计日志脱敏器 (recordAdminAudit) 必须递归遮蔽 delivered_payload 明文交付凭证', async () => {
    const rawCredential = 'SECRET-CARD-LINE-1\nSECRET-CARD-LINE-2';
    await recordAdminAudit(
      ctx.db,
      {
        actorUserId: adminUser.id,
        actorEmail: adminUser.email,
        actorRole: 'admin',
        ip: '127.0.0.1',
        userAgent: 'vitest',
        requestId: 'req-w121-audit',
      },
      {
        action: 'order.manual_confirm',
        targetType: 'order',
        targetId: 'ORD-W121-AUDIT',
        summary: '验证 delivered_payload 递归脱敏',
        before: { status: 'paid', delivered_payload: rawCredential },
        after: { status: 'delivered', nested: { delivered_payload: rawCredential } },
      }
    );

    const rows = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.targetId, 'ORD-W121-AUDIT'));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.beforeJson).not.toContain('SECRET-CARD-LINE-1');
    expect(rows[0]?.afterJson).not.toContain('SECRET-CARD-LINE-1');
    expect(rows[0]?.beforeJson).toContain(`***(len=${rawCredential.length})`);
    expect(rows[0]?.afterJson).toContain(`***(len=${rawCredential.length})`);
  });
});
