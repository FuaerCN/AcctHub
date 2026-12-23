import { desc, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { adminAuditLogs, siteSettings, users } from '../../worker/db/schema/index';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { generateTotpSecretBase32 } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 105：管理端 RBAC、2FA 锁定边界与支付凭据审计单源真相加固', () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('[W105-1] 支付插件审计按插件维度从 paymentPluginSecretFields 取单源真相：alipay_f2f 轮换 private_key 记录 credentials_updated=true，balance 传入无关密钥字段记录 false 且明文零泄露', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const fakeAlipayKey = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQW105SECRET';

    const alipayRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/payment-plugins/alipay_f2f', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        config: {
          app_id: '2021000105000001',
          private_key: fakeAlipayKey,
        },
      }),
    });
    expect(alipayRes.status).toBe(200);
    expect(alipayRes.data.ok).toBe(true);

    const balanceRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/payment-plugins/balance', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        enabled: true,
        config: {
          key: 'should-not-trigger-credentials-updated',
          secret_key: 'ignored-for-balance',
        },
      }),
    });
    expect(balanceRes.status).toBe(200);
    expect(balanceRes.data.ok).toBe(true);

    const logs = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'payment-plugins.update'))
      .orderBy(desc(adminAuditLogs.id));

    const alipayLog = logs.find((row) => row.targetId === 'alipay_f2f');
    const balanceLog = logs.find((row) => row.targetId === 'balance');
    expect(alipayLog).toBeTruthy();
    expect(balanceLog).toBeTruthy();
    expect(JSON.parse(alipayLog?.afterJson ?? '{}')).toEqual({
      enabled: true,
      credentials_updated: true,
    });
    expect(alipayLog?.afterJson ?? '').not.toContain(fakeAlipayKey);
    expect(JSON.parse(balanceLog?.afterJson ?? '{}')).toEqual({
      enabled: true,
      credentials_updated: false,
    });

    // 通过管理端审计查询接口与 CSV 导出接口核验安全快照透出与零明文泄露
    const apiAudit = await ctx.jsonRequest<{
      logs: Array<{ action: string; targetId: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=payment-plugins.update', { headers: adminHeaders });
    expect(apiAudit.status).toBe(200);
    const apiAlipay = apiAudit.data.logs.find((item) => item.targetId === 'alipay_f2f');
    expect(apiAlipay).toBeTruthy();
    expect(JSON.parse(apiAlipay?.afterJson ?? '{}')).toEqual({
      enabled: true,
      credentials_updated: true,
    });

    const csvRes = await ctx.request('/api/admin/audit-logs/csv?action=payment-plugins.update', {
      headers: adminHeaders,
    });
    expect(csvRes.status).toBe(200);
    const csvText = await csvRes.text();
    expect(csvText).toContain('alipay_f2f');
    expect(csvText).not.toContain(fakeAlipayKey);
  });

  it('[W105-2] POST /api/admin/2fa/setup 在账号级 TOTP 连续错码锁定期间返回 429 拒绝签发新密钥，解锁后恢复可用', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeTruthy();

    const tempSecret = generateTotpSecretBase32();
    for (let i = 0; i < 4; i++) {
      const failRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ secret: tempSecret, code: '000000' }),
      });
      expect(failRes.status).toBe(400);
    }
    const fifthRes = await ctx.jsonRequest<{ code: string }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret: tempSecret, code: '000000' }),
    });
    expect(fifthRes.status).toBe(429);
    expect(fifthRes.data.code).toBe('RATE_LIMITED');

    // 锁定期间 /api/admin/2fa/setup 必须同样返回 429，禁止在暴力锁定窗口内继续签发新 TOTP 密钥
    const blockedSetup = await ctx.jsonRequest<{ code: string; secret?: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(blockedSetup.status).toBe(429);
    expect(blockedSetup.data.code).toBe('RATE_LIMITED');
    expect(blockedSetup.data.secret).toBeUndefined();

    // 清除锁记录后 /api/admin/2fa/setup 恢复正常签发
    await ctx.db.delete(siteSettings).where(eq(siteSettings.key, `admin_totp_lock:${adminRow.id}`));
    const resumedSetup = await ctx.jsonRequest<{ secret: string; otpauth_url: string }>(
      '/api/admin/2fa/setup',
      {
        method: 'POST',
        headers: adminHeaders,
      }
    );
    expect(resumedSetup.status).toBe(200);
    expect(resumedSetup.data.secret).toMatch(/^[A-Z2-7]{32}$/);
    expect(resumedSetup.data.otpauth_url).toContain('otpauth://totp/');
  });

  it('[W105-3] 非管理员请求管理端支付插件与 2FA 路由被 RBAC 拦截，且管理员被拉黑后登录与既有会话均立即失效', async () => {
    const buyerReg = await ctx.jsonRequest<{ token: string }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'w105-buyer@example.test',
        password: 'BuyerPass123!',
        display_name: 'W105 Buyer',
      }),
    });
    expect(buyerReg.status).toBe(200);
    const buyerToken = buyerReg.data.token;

    const buyerPluginRes = await ctx.jsonRequest<{ code: string }>('/api/admin/payment-plugins/alipay_f2f', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${buyerToken}` },
      body: JSON.stringify({ enabled: true, config: { private_key: 'unauthorized' } }),
    });
    expect(buyerPluginRes.status).toBe(403);

    const buyer2FaRes = await ctx.jsonRequest<{ code: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: { Authorization: `Bearer ${buyerToken}` },
    });
    expect(buyer2FaRes.status).toBe(403);

    // 管理员账号被拉黑后登录返回一致的拉黑拒绝，且既有管理员会话立即失效
    const adminHeaders = await ctx.adminHeaders();
    const [adminRow] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminRow).toBeTruthy();

    await ctx.db
      .update(users)
      .set({ status: 'blacklisted', passwordHash: await hashPassword('W105AdminPass!2026') })
      .where(eq(users.id, adminRow.id));

    const blockedLogin = await ctx.jsonRequest<{ code: string; error: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'W105AdminPass!2026',
      }),
    });
    expect(blockedLogin.status).toBe(403);
    expect(blockedLogin.data.error).toContain('黑名单');

    const revokedAdminCall = await ctx.jsonRequest('/api/admin/2fa/status', {
      headers: adminHeaders,
    });
    expect(revokedAdminCall.status).toBe(403);
  });
});
