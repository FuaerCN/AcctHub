import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { users } from '../../worker/db/schema/index';
import { rotateOwnPasswordAndSessionsRepo } from '../../worker/domains/auth/auth.security.repo';
import type { AppBindings, Env } from '../../worker/env';
import * as authCrypto from '../../worker/infra/auth-crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { generateCurrentTotpCode, generateTotpSecretBase32 } from '../../worker/infra/totp';
import { createPublicDemoGuardMiddleware } from '../../worker/middleware/demo-guard.middleware';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 80：管理端 RBAC 改密会话单调递增、演示护盾防尾斜杠绕过、SaaS/退款策略审计快照与登录 2FA 并发强校验', () => {
  let ctx: TestAppContext;

  beforeEach(() => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W80-1] monotonically increments sessionVersion on password rotation even after concurrent version bump', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const [adminBefore] = await ctx.db
      .select()
      .from(users)
      .where(eq(users.email, 'test-operator@example.test'))
      .limit(1);
    expect(adminBefore).toBeTruthy();

    // 模拟在改密哈希窗口内其他会话操作已将 sessionVersion 递增至 +5
    const bumpedVersion = Number(adminBefore.sessionVersion || 0) + 5;
    await ctx.db.update(users).set({ sessionVersion: bumpedVersion }).where(eq(users.id, adminBefore.id));

    const newHash = await authCrypto.hashPassword('NextAdminPassword456!');
    const committedVersion = await rotateOwnPasswordAndSessionsRepo(
      ctx.db,
      adminBefore.id,
      newHash,
      adminBefore.passwordHash
    );
    expect(committedVersion).toBe(bumpedVersion + 1);

    const [adminAfter] = await ctx.db.select().from(users).where(eq(users.id, adminBefore.id)).limit(1);
    expect(adminAfter?.sessionVersion).toBe(bumpedVersion + 1);

    // 旧令牌必须已被吊销
    const staleRes = await ctx.jsonRequest('/api/admin/overview', { headers: adminHeaders });
    expect(staleRes.status).toBe(403);

    // 使用新密码登录后可通过个人改密接口再次单调递增并保持新令牌有效
    const loginRes = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'NextAdminPassword456!',
      }),
    });
    expect(loginRes.status).toBe(200);

    const changeRes = await ctx.jsonRequest<{ ok: boolean; token: string }>('/api/auth/change-password', {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginRes.data.token}` },
      body: JSON.stringify({
        current_password: 'NextAdminPassword456!',
        new_password: 'FinalAdminPassword789!',
      }),
    });
    expect(changeRes.status).toBe(200);
    expect(changeRes.data.ok).toBe(true);

    const [adminFinal] = await ctx.db.select().from(users).where(eq(users.id, adminBefore.id)).limit(1);
    expect(adminFinal?.sessionVersion).toBe(bumpedVersion + 2);

    const freshOverview = await ctx.jsonRequest('/api/admin/overview', {
      headers: { Authorization: `Bearer ${changeRes.data.token}` },
    });
    expect(freshOverview.status).toBe(200);
  });

  it('[W80-2] blocks trailing-slash bypasses and risk/config writes under PUBLIC_DEMO_MODE', async () => {
    const app = new Hono<AppBindings>();
    app.use('/api/*', createPublicDemoGuardMiddleware());
    app.all('/api/*', (c) => c.json({ ok: true }));

    const demoEnv = {
      APP_ENV: 'development',
      SANDBOX_MODE: 'true',
      PUBLIC_DEMO_MODE: 'true',
    } as Env;

    for (const [method, path] of [
      ['PUT', '/api/admin/risk/config'],
      ['PUT', '/api/admin/risk/config/'],
      ['PUT', '/api/admin/members/1/password/'],
      ['PUT', '/api/admin/members/1/status/'],
      ['POST', '/api/admin/members/1/revoke-sessions/'],
      ['DELETE', '/api/admin/members/2/'],
      ['PUT', '/api/admin/saas-config/'],
      ['PUT', '/api/admin/saas-policy/'],
    ] as const) {
      const res = await app.request(`http://127.0.0.1${path}`, { method }, demoEnv);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toMatchObject({ code: 'DEMO_MODE_READONLY' });
    }
  });

  it('[W80-3] records secret-free structured audit snapshots for saas-policy, saas-config, and refund-policy updates', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const rawCfToken = 'cf_secret_token_w80_never_leak_99887766';

    const policyRes = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        main_hostnames: 'main.w80.example',
        saas_allow_own_payment_global: true,
        saas_allow_private_products_global: true,
        private_product_platform_fee_pct: 5,
        neutral_base_domain: 'shops.w80.example',
        saas_cname_target: 'edge.w80.example',
        cf_saas_api_token: rawCfToken,
      }),
    });
    expect(policyRes.status).toBe(200);

    const saasCfgRes = await ctx.jsonRequest('/api/admin/saas-config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        agent_signup_platform_fee_pct: 12,
        agent_withdrawal_fee_pct: 3.5,
        cf_saas_api_token: rawCfToken,
      }),
    });
    expect(saasCfgRes.status).toBe(200);

    const refundRes = await ctx.jsonRequest('/api/admin/refund-policy', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ mode: 'manual' }),
    });
    expect(refundRes.status).toBe(200);

    const auditRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; afterJson: string }>;
    }>('/api/admin/audit-logs?limit=20', {
      headers: adminHeaders,
    });
    expect(auditRes.status).toBe(200);

    const policyLog = auditRes.data.logs.find((l) => l.action === 'saas-policy.update');
    expect(policyLog).toBeTruthy();
    expect(policyLog?.afterJson).not.toContain(rawCfToken);
    expect(JSON.parse(policyLog?.afterJson || '{}')).toMatchObject({
      main_hostnames: 'main.w80.example',
      saas_allow_own_payment_global: true,
      saas_allow_private_products_global: true,
      private_product_platform_fee_pct: 5,
      neutral_base_domain: 'shops.w80.example',
      saas_cname_target: 'edge.w80.example',
      credentials_updated: true,
    });

    const cfgLog = auditRes.data.logs.find((l) => l.action === 'saas-config.update');
    expect(cfgLog).toBeTruthy();
    expect(cfgLog?.afterJson).not.toContain(rawCfToken);
    expect(JSON.parse(cfgLog?.afterJson || '{}')).toMatchObject({
      agent_signup_platform_fee_pct: 12,
      agent_withdrawal_fee_pct: 3.5,
      credentials_updated: true,
    });

    const refundLog = auditRes.data.logs.find((l) => l.action === 'refund-policy.update');
    expect(refundLog).toBeTruthy();
    expect(JSON.parse(refundLog?.afterJson || '{}')).toEqual({ mode: 'manual' });
  });

  it('[W80-4] re-reads admin state after PBKDF2 in loginUser so concurrently enabled 2FA cannot be bypassed', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const secret = generateTotpSecretBase32();
    const bindCode = await generateCurrentTotpCode(secret);

    const origVerify = authCrypto.verifyPassword;
    let enabledDuringVerify = false;
    vi.spyOn(authCrypto, 'verifyPassword').mockImplementation(async (pwd, hash) => {
      const ok = await origVerify(pwd, hash);
      if (ok && !enabledDuringVerify) {
        enabledDuringVerify = true;
        const enableRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ secret, code: bindCode }),
        });
        expect(enableRes.status).toBe(200);
      }
      return ok;
    });

    const bypassAttempt = await ctx.jsonRequest<{ code?: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
      }),
    });
    expect(bypassAttempt.status).toBe(401);
    expect(bypassAttempt.data.code).toBe('TOTP_REQUIRED');

    const freshCode = await generateCurrentTotpCode(secret, Date.now() + 30_000);
    const validLogin = await ctx.jsonRequest<{ token?: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({
        email: 'test-operator@example.test',
        password: 'FixtureAdminPassword123!',
        totp_code: freshCode,
      }),
    });
    expect(validLogin.status).toBe(200);
    expect(validLogin.data.token).toBeTruthy();
  });
});
