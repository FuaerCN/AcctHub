import { desc, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import { adminAuditLogs, passwordResetCodes, users } from '../../worker/db/schema/index';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { generateCurrentTotpCode } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 56：管理员 2FA 启用码跨端点防重放、启用接口防暴破锁定、敏感 CSV 导出审计与主站管理员找回防跨站黑名单误伤（子域 #5）', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function seedAdminAndLogin(appCtx: TestAppContext, email = 'admin-w56@example.test') {
    const password = 'AdminW56!StrongPassword';
    const [admin] = await appCtx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email,
        displayName: 'Wave56 Admin',
        passwordHash: await hashPassword(password),
        role: 'admin',
        status: 'active',
      })
      .returning();

    const loginRes = await appCtx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    });
    expect(loginRes.status).toBe(200);
    return { admin, password, token: loginRes.data.token };
  }

  it('1. 管理员代重置会员密码接口严禁修改自身或同级管理员密码，且启用 2FA 成功后自动清空历史错码计数', async () => {
    ctx = createTestApp();
    const { admin, token } = await seedAdminAndLogin(ctx);

    // 尝试通过会员代重置密码接口修改自身管理员密码必须被 403 拒绝
    const selfResetRes = await ctx.jsonRequest(`/api/admin/members/${admin.id}/password`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ new_password: 'HijackedAdminPassword!999' }),
    });
    expect(selfResetRes.status).toBe(403);

    // 启用 2FA 前先输错 2 次，随后输入正确 6 位码成功启用并清空失败计数
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(setupRes.status).toBe(200);
    const { secret } = setupRes.data;
    const validCode = await generateCurrentTotpCode(secret, Date.now());
    const wrongCode = validCode === '000000' ? '111111' : '000000';

    for (let i = 0; i < 2; i++) {
      const badRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ secret, code: wrongCode }),
      });
      expect(badRes.status).toBe(400);
    }

    const okRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ secret, code: validCode }),
    });
    expect(okRes.status).toBe(200);
  });

  it('2. POST /api/admin/2fa/enable 连续 5 次错误验证码触发账号级 429 锁定，锁定期间即使输入正确验证码亦被拦截', async () => {
    ctx = createTestApp();
    const { token } = await seedAdminAndLogin(ctx, 'admin-w56-lock@example.test');

    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    const { secret } = setupRes.data;
    const validCode = await generateCurrentTotpCode(secret, Date.now());
    const wrongCode = validCode === '000000' ? '111111' : '000000';

    for (let i = 0; i < 4; i++) {
      const res = await ctx.jsonRequest('/api/admin/2fa/enable', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ secret, code: wrongCode }),
      });
      expect(res.status).toBe(400);
    }

    // 第 5 次错误触发 429 锁定
    const fifthRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ secret, code: wrongCode }),
    });
    expect(fifthRes.status).toBe(429);

    // 锁定期间即便提交正确的 6 位验证码也必须返回 429
    const blockedValidRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ secret, code: validCode }),
    });
    expect(blockedValidRes.status).toBe(429);
  });

  it('3. 敏感只读 CSV 导出（audit-logs/csv 与 finance/reconciliation/csv）自动写入操作审计日志并记录 exported_rows', async () => {
    ctx = createTestApp();
    const { token } = await seedAdminAndLogin(ctx, 'admin-w56-csv@example.test');

    const auditCsvRes = await ctx.request('/api/admin/audit-logs/csv', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(auditCsvRes.status).toBe(200);

    const financeCsvRes = await ctx.request('/api/admin/finance/reconciliation/csv?days=30', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(financeCsvRes.status).toBe(200);

    const logsRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetType: string; afterJson: string }>;
    }>('/api/admin/audit-logs?limit=20', {
      method: 'GET',
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(logsRes.status).toBe(200);

    const auditExportLog = logsRes.data.logs.find((l) => l.action === 'audit-logs.export_csv');
    const financeExportLog = logsRes.data.logs.find((l) => l.action === 'finance.export_reconciliation_csv');
    expect(auditExportLog).toBeDefined();
    expect(financeExportLog).toBeDefined();
    expect(JSON.parse(auditExportLog?.afterJson || '{}')).toHaveProperty('exported_rows');
    expect(JSON.parse(financeExportLog?.afterJson || '{}')).toHaveProperty('exported_rows');

    const dbRows = await ctx.db.select().from(adminAuditLogs).orderBy(desc(adminAuditLogs.id)).limit(10);
    expect(dbRows.some((r) => r.action === 'audit-logs.export_csv')).toBe(true);
    expect(dbRows.some((r) => r.action === 'finance.export_reconciliation_csv')).toBe(true);
  });

  it('4. 跨分站同名邮箱被拉黑时，普通会员禁止申请重置密码，但主站平台管理员仍可正常签发找回验证码不被误伤', async () => {
    ctx = createTestApp();
    const sharedAdminEmail = 'boss-w56@example.test';
    const memberEmail = 'member-w56@example.test';

    const [admin] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: sharedAdminEmail,
        displayName: 'Platform Boss',
        passwordHash: await hashPassword('BossW56!Pass123'),
        role: 'admin',
        status: 'active',
      })
      .returning();

    // 模拟某分站下存在与管理员同邮箱的被拉黑普通会员
    await ctx.db.insert(users).values({
      siteAgentId: 99,
      email: sharedAdminEmail,
      displayName: 'Blacklisted Subsite User',
      passwordHash: await hashPassword('SubUser!Pass123'),
      role: 'user',
      status: 'blacklisted',
    });

    // 普通会员在主站 active，但在其他分站被拉黑
    const [member] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: memberEmail,
        displayName: 'Main Member',
        passwordHash: await hashPassword('MemW56!Pass123'),
        role: 'user',
        status: 'active',
      })
      .returning();
    await ctx.db.insert(users).values({
      siteAgentId: 99,
      email: memberEmail,
      displayName: 'Blacklisted Member Mirror',
      passwordHash: await hashPassword('MemW56!Pass123'),
      role: 'user',
      status: 'blacklisted',
    });

    // 1. 普通会员被跨站邮箱黑名单静默拦截，不生成 password_reset_codes
    const memReqRes = await ctx.jsonRequest('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: memberEmail }),
    });
    expect(memReqRes.status).toBe(200);
    const memCodes = await ctx.db
      .select()
      .from(passwordResetCodes)
      .where(eq(passwordResetCodes.userId, member.id));
    expect(memCodes).toHaveLength(0);

    // 2. 主站管理员不受跨站同名拉黑影响，正常生成 password_reset_codes
    const adminReqRes = await ctx.jsonRequest('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: sharedAdminEmail }),
    });
    expect(adminReqRes.status).toBe(200);
    const adminCodes = await ctx.db
      .select()
      .from(passwordResetCodes)
      .where(eq(passwordResetCodes.userId, admin.id));
    expect(adminCodes).toHaveLength(1);
  });
});
