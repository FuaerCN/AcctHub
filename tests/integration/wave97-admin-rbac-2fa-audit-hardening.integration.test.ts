import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminAuditLogs, siteSettings, users } from '../../worker/db/schema/index';
import { updateUserPasswordHash } from '../../worker/domains/account/account.repo';
import { disableAdmin2Fa, enableAdmin2Fa, setupAdmin2Fa } from '../../worker/domains/auth/admin-2fa.service';
import {
  disableAdminTotpRepo,
  enableAdminTotpRepo,
  rotateOwnPasswordAndSessionsRepo,
  updatePasswordAndRevokeSessionsRepo,
} from '../../worker/domains/auth/auth.security.repo';
import { commitSystemSetupRepo } from '../../worker/domains/setup/setup.repo';
import { app } from '../../worker/index';
import { recordAdminAudit } from '../../worker/infra/audit';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep, generateTotpSecretBase32 } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 97：管理端 RBAC 与 2FA 审计加固（续办防绑定步长重放、改密/2FA 活跃态 SQL 原子守卫与审计凭据脱敏）', () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('[W97-1] /api/setup/initialize 续办拒绝重放 2FA enableStep 验证码，且 commitSystemSetupRepo 拒绝非 active 管理员提交', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeTruthy();

    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(setupRes.status).toBe(200);
    const secret = setupRes.data.secret;
    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await computeTotpCodeAtStep(secret, stepNow);

    const enableRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);

    // 模拟冷启动安装未完成
    await ctx.db.delete(siteSettings).where(eq(siteSettings.key, 'system_initialized'));
    const setupEnv = { ...ctx.env, ADMIN_SECRET: 'w97-setup-secret-key-123456' };

    // 重放开启 2FA 时同周期验证码续办必须返回 401
    const replayRes = await app.request(
      'http://127.0.0.1/api/setup/initialize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setup_secret: 'w97-setup-secret-key-123456',
          admin_email: 'test-operator@example.test',
          admin_password: 'FixtureAdminPassword123!',
          totp_code: enableCode,
          brand_name: 'Wave97 Store',
        }),
      },
      setupEnv
    );
    expect(replayRes.status).toBe(401);
    expect(String(((await replayRes.json()) as { error?: string }).error || '')).toContain(
      '不可重放开启两步验证时使用的同一周期验证码'
    );

    // 即使绕过前置检查直接调用 commitSystemSetupRepo，管理员非 active 时也必须原子拒绝提交且不写 system_initialized
    await ctx.db.update(users).set({ status: 'blacklisted' }).where(eq(users.id, adminRow.id));
    const blockedCommit = await commitSystemSetupRepo(ctx.db, {
      email: adminRow.email,
      displayName: adminRow.displayName,
      passwordHash: adminRow.passwordHash,
      resume: true,
      brandName: 'Blocked Store',
      brandTagline: 'Blocked',
      ip: '127.0.0.1',
      userAgent: 'w97-test',
    });
    expect(blockedCommit).toBeNull();

    const [initRow] = await ctx.db
      .select()
      .from(siteSettings)
      .where(eq(siteSettings.key, 'system_initialized'))
      .limit(1);
    expect(initRow).toBeUndefined();
  });

  it('[W97-2] 自主改密与密码重置 Repo 层 SQL 原子守卫拒绝非 active 账号，且不阻断管理员代重置', async () => {
    const [member] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w97-member@example.test',
        displayName: 'W97 Member',
        passwordHash: await hashPassword('OldPassword123!'),
        role: 'user',
        status: 'blacklisted',
        balance: 0,
      })
      .returning();
    expect(member).toBeTruthy();

    const newHash = await hashPassword('NewPassword456!');

    // 1) rotateOwnPasswordAndSessionsRepo 拒绝非 active 账号
    const rotatedOwn = await rotateOwnPasswordAndSessionsRepo(
      ctx.db,
      member.id,
      newHash,
      member.passwordHash
    );
    expect(rotatedOwn).toBeNull();

    // 2) updateUserPasswordHash (account.repo) 拒绝非 active 账号
    const updatedAcct = await updateUserPasswordHash(ctx.db, member.id, member.passwordHash, newHash);
    expect(updatedAcct).toBe(false);

    // 3) updatePasswordAndRevokeSessionsRepo 在 requireActiveStatus=true 时拒绝非 active 账号
    const resetSelfBlocked = await updatePasswordAndRevokeSessionsRepo(
      ctx.db,
      member.id,
      newHash,
      undefined,
      undefined,
      false,
      true
    );
    expect(resetSelfBlocked).toBe(false);

    // 4) 管理员代重置（excludeAdminRole=true, requireActiveStatus=false）仍可合法重置被拉黑会员密码
    const adminResetAllowed = await updatePasswordAndRevokeSessionsRepo(
      ctx.db,
      member.id,
      newHash,
      undefined,
      undefined,
      true,
      false
    );
    expect(adminResetAllowed).toBe(true);
  });

  it('[W97-3] 管理员非 active 时禁止 setup/enable/disable 2FA，且 Repo 层原子拒绝篡改', async () => {
    await ctx.adminHeaders();
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeTruthy();

    const secret = generateTotpSecretBase32();
    const stepNow = Math.floor(Date.now() / 30_000);
    const code = await computeTotpCodeAtStep(secret, stepNow);
    const encSecret = await encryptSecret(ctx.env, secret, `admin-totp:${adminRow.id}`);

    await ctx.db.update(users).set({ status: 'blacklisted' }).where(eq(users.id, adminRow.id));

    await expect(setupAdmin2Fa(ctx.env, adminRow.id)).rejects.toMatchObject({ status: 403 });
    await expect(enableAdmin2Fa(ctx.env, adminRow.id, { secret, code })).rejects.toMatchObject({
      status: 403,
    });
    expect(await enableAdminTotpRepo(ctx.db, adminRow.id, encSecret, stepNow, null)).toBe(false);

    // 即使数据库中已开启 2FA，受限管理员也无法关闭 2FA
    await ctx.db
      .update(users)
      .set({ totpEnabled: 1, totpSecretEnc: encSecret })
      .where(eq(users.id, adminRow.id));
    const nextCode = await computeTotpCodeAtStep(secret, stepNow + 1);
    await expect(disableAdmin2Fa(ctx.env, adminRow.id, { code: nextCode })).rejects.toMatchObject({
      status: 403,
    });
    expect(await disableAdminTotpRepo(ctx.db, adminRow.id, null)).toBe(false);
  });

  it('[W97-4] recordAdminAudit 自动脱敏 credential/reset_code/backup_code/bearer/jwt 明文并保留布尔标记位', async () => {
    await recordAdminAudit(
      ctx.db,
      {
        actorUserId: 1,
        actorEmail: 'test-operator@example.test',
        actorRole: 'admin',
        ip: '127.0.0.1',
      },
      {
        action: 'w97.security.audit',
        targetType: 'system',
        targetId: '1',
        summary: 'Wave 97 审计脱敏校验',
        after: {
          credential: 'raw-secret-cred-999',
          reset_code: '654321',
          backup_code: 'BKUP-8899-AABB',
          bearer: 'eyJhbGciOiJIUzI1NiJ9.payload.sig',
          jwt: 'jwt-raw-token-value',
          credentials_updated: true,
        },
      }
    );

    const [row] = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'w97.security.audit'))
      .limit(1);
    expect(row).toBeTruthy();
    expect(row.afterJson).not.toContain('raw-secret-cred-999');
    expect(row.afterJson).not.toContain('654321');
    expect(row.afterJson).not.toContain('BKUP-8899-AABB');
    expect(row.afterJson).not.toContain('eyJhbGciOiJIUzI1NiJ9');
    expect(row.afterJson).not.toContain('jwt-raw-token-value');

    const parsed = JSON.parse(row.afterJson) as Record<string, unknown>;
    expect(parsed.credentials_updated).toBe(true);
    expect(String(parsed.credential)).toMatch(/^\*\*\*/);
    expect(String(parsed.reset_code)).toMatch(/^\*\*\*/);
    expect(String(parsed.backup_code)).toMatch(/^\*\*\*/);
    expect(String(parsed.bearer)).toMatch(/^\*\*\*/);
    expect(String(parsed.jwt)).toMatch(/^\*\*\*/);
  });
});
