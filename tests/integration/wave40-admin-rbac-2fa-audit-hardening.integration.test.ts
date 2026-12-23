import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  adminAuditLogs,
  agents,
  agentWithdrawals,
  passwordResetCodes,
  userSessions,
  users,
} from '../../worker/db/schema/index';
import { disableAdminTotpRepo, enableAdminTotpRepo } from '../../worker/domains/auth/auth.security.repo';
import { recordAdminAudit } from '../../worker/infra/audit';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 40：管理端 2FA 会话版本原子递增、会员下线/拉黑清重置码、黑名单 IP 登录/找回封堵与高危审计快照加固', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 2FA 开关原子递增 sessionVersion 阻断在途并发旧版本会话，且无 preserveTokenHash 时全量吊销管理员会话', async () => {
    const [adminBefore] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminBefore).toBeDefined();
    const initialVersion = Number(adminBefore.sessionVersion || 0);

    // 1.1 开启 2FA：当前会话保持有效且 sessionVersion 原子递增并同步到当前会话行
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminAuth,
    });
    expect(setupRes.status).toBe(200);
    const stepNow = Math.floor(Date.now() / 30_000);
    const codeEnable = await computeTotpCodeAtStep(setupRes.data.secret, stepNow - 1);

    const enableRes = await ctx.jsonRequest<{ ok: boolean; enabled: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ secret: setupRes.data.secret, code: codeEnable }),
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.data.enabled).toBe(true);

    const [adminAfterEnable] = await ctx.db.select().from(users).where(eq(users.id, adminBefore.id)).limit(1);
    expect(Number(adminAfterEnable.sessionVersion)).toBe(initialVersion + 1);

    // 保留的当前管理员令牌仍可正常访问总控接口
    const stillValid = await ctx.jsonRequest<{ enabled: boolean }>('/api/admin/2fa/status', {
      headers: adminAuth,
    });
    expect(stillValid.status).toBe(200);
    expect(stillValid.data.enabled).toBe(true);

    // 模拟在途并发登录写入了一条旧 sessionVersion 的会话行 -> 访问总控必须立即被拒
    const staleToken = 'eyJhbGciOiJIUzI1NiJ9.stale.token';
    await ctx.db.insert(userSessions).values({
      tokenHash: await sha256Hex(staleToken),
      userId: adminBefore.id,
      sessionVersion: initialVersion,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    });
    const staleCheck = await ctx.jsonRequest('/api/admin/2fa/status', {
      headers: { Authorization: `Bearer ${staleToken}` },
    });
    expect(staleCheck.status).toBe(403);

    // 1.2 关闭 2FA（不传 preserveTokenHash）必须原子递增 sessionVersion 并全量清空所有管理员会话
    const disabled = await disableAdminTotpRepo(ctx.db, adminBefore.id, null);
    expect(disabled).toBe(true);

    const [adminAfterDisable] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.id, adminBefore.id))
      .limit(1);
    expect(Number(adminAfterDisable.sessionVersion)).toBe(initialVersion + 2);
    expect(adminAfterDisable.totpEnabled).toBe(0);

    const remainingSessions = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, adminBefore.id));
    expect(remainingSessions.length).toBe(0);

    // 1.3 开启 2FA（不传 preserveTokenHash）同样全量清空会话
    const reEnabled = await enableAdminTotpRepo(ctx.db, adminBefore.id, 'enc-placeholder', stepNow, null);
    expect(reEnabled).toBe(true);
    const sessionsAfterReEnable = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, adminBefore.id));
    expect(sessionsAfterReEnable.length).toBe(0);
  });

  it('2. 管理端强制下线与拉黑同步原子清除在途未用密码重置码，阻断解封/踢出后的重置劫持', async () => {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w40-member@example.test', password: 'Password123!' }),
      }
    );
    expect(reg.status).toBe(200);
    const memberId = reg.data.user.id;
    const memberEmail = reg.data.user.email;

    // 2.1 插入一条未核销密码重置码，管理端执行 revoke-sessions 后必须同步清除
    const code1 = '246810';
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: memberId,
      email: memberEmail,
      codeHash: await sha256Hex(`pwd-reset:0:${memberEmail}:${code1}`),
      expiresAt: '2099-12-31 23:59:59',
    });

    const revokeRes = await ctx.jsonRequest(`/api/admin/members/${memberId}/revoke-sessions`, {
      method: 'POST',
      headers: adminAuth,
    });
    expect(revokeRes.status).toBe(200);

    const afterRevokeCodes = await ctx.db
      .select()
      .from(passwordResetCodes)
      .where(eq(passwordResetCodes.userId, memberId));
    expect(afterRevokeCodes.length).toBe(0);

    const hijackAfterRevoke = await ctx.jsonRequest('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email: memberEmail, code: code1, new_password: 'HijackedPassword123!' }),
    });
    expect(hijackAfterRevoke.status).toBe(400);

    // 2.2 再次插入未用重置码 -> 拉黑账号 -> 解除拉黑 -> 旧重置码必须已销毁不可核销
    const code2 = '135790';
    await ctx.db.insert(passwordResetCodes).values({
      siteAgentId: 0,
      userId: memberId,
      email: memberEmail,
      codeHash: await sha256Hex(`pwd-reset:0:${memberEmail}:${code2}`),
      expiresAt: '2099-12-31 23:59:59',
    });

    const banRes = await ctx.jsonRequest(`/api/admin/members/${memberId}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'blacklisted', reason: '风控拉黑测试' }),
    });
    expect(banRes.status).toBe(200);

    const afterBanCodes = await ctx.db
      .select()
      .from(passwordResetCodes)
      .where(eq(passwordResetCodes.userId, memberId));
    expect(afterBanCodes.length).toBe(0);

    const unbanRes = await ctx.jsonRequest(`/api/admin/members/${memberId}/status`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ status: 'active', reason: '误封恢复' }),
    });
    expect(unbanRes.status).toBe(200);

    const hijackAfterUnban = await ctx.jsonRequest('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({ email: memberEmail, code: code2, new_password: 'HijackedAgain123!' }),
    });
    expect(hijackAfterUnban.status).toBe(400);
  });

  it('3. 黑名单 IP 全链路拦截普通会员登录、发起重置与核销重置，同时保留管理员应急登录防自锁', async () => {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      '/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({ email: 'w40-ip-user@example.test', password: 'Password123!' }),
      }
    );
    expect(reg.status).toBe(200);

    const blockedIp = '198.51.100.77';
    const addBlack = await ctx.jsonRequest('/api/admin/risk/ip-blacklist', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ ip_pattern: blockedIp, reason: 'Wave 40 黑名单 IP 封堵测试' }),
    });
    expect(addBlack.status).toBe(201);

    // 3.1 黑名单 IP 登录普通会员 -> 403
    const blockedLogin = await ctx.jsonRequest('/api/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': blockedIp },
      body: JSON.stringify({ email: 'w40-ip-user@example.test', password: 'Password123!' }),
    });
    expect(blockedLogin.status).toBe(403);

    // 3.2 黑名单 IP 发起忘记密码 -> 403
    const blockedForgot = await ctx.jsonRequest('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': blockedIp },
      body: JSON.stringify({ email: 'w40-ip-user@example.test' }),
    });
    expect(blockedForgot.status).toBe(403);

    // 3.3 黑名单 IP 核销密码重置 -> 403
    const blockedReset = await ctx.jsonRequest('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': blockedIp },
      body: JSON.stringify({
        email: 'w40-ip-user@example.test',
        code: '123456',
        new_password: 'NewPassword123!',
      }),
    });
    expect(blockedReset.status).toBe(403);

    // 3.4 管理员从黑名单 IP 仍可应急登录以解除误封（防自锁）
    const adminLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': blockedIp },
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
      }),
    });
    expect(adminLogin.status).toBe(200);
    expect(adminLogin.data.token).toBeTruthy();
  });

  it('4. 扩展审计脱敏覆盖 TOTP/SMTP/签名密钥 + 提现审核审计安全快照可检索 + /api/setup/status 禁缓存', async () => {
    // 4.1 /api/setup/status 必须携带 Cache-Control: no-store
    const setupStatus = await ctx.request('/api/setup/status');
    expect(setupStatus.status).toBe(200);
    expect(setupStatus.headers.get('cache-control')).toContain('no-store');

    // 4.2 recordAdminAudit 必须脱敏 totp_code / otpauth_url / smtp_pass / signing_key，同时保留 totp_verified 布尔标记
    await recordAdminAudit(
      ctx.db,
      {
        actorUserId: 1,
        actorEmail: 'test-operator@example.test',
        actorRole: 'admin',
      },
      {
        action: 'w40.sanitize_check',
        targetType: 'system',
        summary: 'Wave 40 敏感键脱敏校验',
        after: {
          totp_code: '654321',
          otpauth_url: 'otpauth://totp/AcctHub:admin?secret=JBSWY3DPEHPK3PXP',
          smtp_pass: 'SuperSecretSmtpPass!',
          signing_key: 'sk_live_very_secret',
          recovery_code: 'RCV-9988-7766',
          totp_verified: true,
        },
      }
    );

    const [sanitizedRow] = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'w40.sanitize_check'))
      .limit(1);
    expect(sanitizedRow).toBeDefined();
    expect(sanitizedRow.afterJson).not.toContain('654321');
    expect(sanitizedRow.afterJson).not.toContain('JBSWY3DPEHPK3PXP');
    expect(sanitizedRow.afterJson).not.toContain('SuperSecretSmtpPass');
    expect(sanitizedRow.afterJson).not.toContain('sk_live_very_secret');
    expect(sanitizedRow.afterJson).not.toContain('RCV-9988-7766');
    const parsedSanitized = JSON.parse(sanitizedRow.afterJson) as Record<string, unknown>;
    expect(parsedSanitized.totp_verified).toBe(true);

    // 4.3 代理提现审核 (PUT /api/admin/withdrawals/:id) 必须落盘 withdrawals.update 安全快照并可在审计查询中透出
    const agentReg = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w40-agent@example.test', password: 'Password123!' }),
    });
    expect(agentReg.status).toBe(200);
    const [agentRow] = await ctx.db
      .insert(agents)
      .values({
        userId: agentReg.data.user.id,
        slug: 'w40-agent-shop',
        brandName: 'W40 Agent Shop',
        status: 'active',
        apiKey: 'w40-api-key-placeholder',
        apiKeyHash: await sha256Hex('w40-api-key'),
      })
      .returning({ id: agents.id });

    const [withdrawalRow] = await ctx.db
      .insert(agentWithdrawals)
      .values({
        agentId: agentRow.id,
        userId: agentReg.data.user.id,
        amount: 50,
        feeAmount: 0,
        netAmount: 50,
        channel: 'alipay',
        accountInfo: 'agent@example.test',
        status: 'pending',
      })
      .returning({ id: agentWithdrawals.id });

    const reviewRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `/api/admin/withdrawals/${withdrawalRow.id}`,
      {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({ action: 'rejected', admin_note: '测试驳回审计快照' }),
      }
    );
    expect(reviewRes.status).toBe(200);
    expect(reviewRes.data.status).toBe('rejected');

    const auditQuery = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=withdrawals.update', {
      headers: adminAuth,
    });
    expect(auditQuery.status).toBe(200);
    const match = auditQuery.data.logs.find((l) => l.targetId === String(withdrawalRow.id));
    expect(match).toBeDefined();
    expect(JSON.parse(match?.afterJson || '{}')).toEqual({ status: 'rejected' });
  });
});
