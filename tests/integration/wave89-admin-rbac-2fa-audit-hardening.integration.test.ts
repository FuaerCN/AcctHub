import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { siteSettings, userSessions, users } from '../../worker/db/schema/index';
import { enableAdminTotpRepo } from '../../worker/domains/auth/auth.security.repo';
import type { AppBindings, Env } from '../../worker/env';
import { app } from '../../worker/index';
import { encryptSecret, sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep, generateTotpSecretBase32 } from '../../worker/infra/totp';
import { createPublicDemoGuardMiddleware } from '../../worker/middleware/demo-guard.middleware';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 89：管理端 RBAC 与 2FA 审计加固（账户改密防绑定步长重放、冷启动续办 2FA 守卫、概览零状态泄露与 AI 密钥脱敏审计）', () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();
  });

  afterEach(async () => {
    await ctx.close();
  });

  it('[W89-1] PUT /api/account/password 拒绝重放开启 2FA 时的同一周期验证码，且启用 2FA 时绝不复活过期会话', async () => {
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

    const enableRes = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);

    // 同一周期内向 /api/account/password 重放开启 2FA 的 enableCode 必须 401 拒绝
    const replayRes = await ctx.jsonRequest<{ error?: string }>('/api/account/password', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        current_password: 'FixtureAdminPassword123!',
        new_password: 'HijackedAdminPassword999!',
        totp_code: enableCode,
      }),
    });
    expect(replayRes.status).toBe(401);
    expect(String(replayRes.data.error || '')).toContain('不可重放开启两步验证时使用的同一周期验证码');

    // 进入下一 30 秒步长后使用新鲜验证码可正常通过 /api/account/password 改密
    const nextCode = await computeTotpCodeAtStep(secret, stepNow + 1);
    const validChangeRes = await ctx.jsonRequest<{ ok: boolean }>('/api/account/password', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        current_password: 'FixtureAdminPassword123!',
        new_password: 'ValidRotatedAdminPassword123!',
        totp_code: nextCode,
      }),
    });
    expect(validChangeRes.status).toBe(200);
    expect(validChangeRes.data.ok).toBe(true);

    // 验证 enableAdminTotpRepo 传入已过期的 preserveTokenHash 时会将其物理清理而非升级复活
    await ctx.db.update(users).set({ totpEnabled: 0, totpSecretEnc: '' }).where(eq(users.id, adminRow.id));
    const expiredHash = await sha256Hex('expired-bearer-token-w89');
    await ctx.db.insert(userSessions).values({
      tokenHash: expiredHash,
      userId: adminRow.id,
      sessionVersion: Number(adminRow.sessionVersion || 0) + 2,
      expiresAt: Math.floor(Date.now() / 1000) - 60,
    });
    const nextSecret = generateTotpSecretBase32();
    const encSecret = await encryptSecret(ctx.env, nextSecret, `admin-totp:${adminRow.id}`);
    const enabled = await enableAdminTotpRepo(ctx.db, adminRow.id, encSecret, stepNow + 2, expiredHash);
    expect(enabled).toBe(true);
    const remainingExpired = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.tokenHash, expiredHash));
    expect(remainingExpired).toHaveLength(0);
  });

  it('[W89-2] /api/setup/initialize 续办模式强制校验现存管理员 active 状态与 2FA 验证码，且在 PUBLIC_DEMO_MODE 下被演示护盾拦截', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    const secret = setupRes.data.secret;
    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await computeTotpCodeAtStep(secret, stepNow - 1);
    const enableRes = await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);

    // 模拟安装中途中断（管理员已存在并开启 2FA，但 system_initialized 尚未标记）
    await ctx.db.delete(siteSettings).where(eq(siteSettings.key, 'system_initialized'));
    const setupEnv = { ...ctx.env, ADMIN_SECRET: 'w89-setup-secret-key-123456' };

    // 未携带 totp_code 续办必须返回 401 TOTP_REQUIRED，严禁绕过 2FA 签发管理员令牌
    const noTotpRes = await app.request(
      'http://127.0.0.1/api/setup/initialize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setup_secret: 'w89-setup-secret-key-123456',
          admin_email: 'test-operator@example.test',
          admin_password: 'FixtureAdminPassword123!',
          brand_name: 'Wave89 Store',
        }),
      },
      setupEnv
    );
    expect(noTotpRes.status).toBe(401);
    expect(await noTotpRes.json()).toMatchObject({ code: 'TOTP_REQUIRED' });

    // 管理员若处于非 active 状态同样拒绝续办
    await ctx.db
      .update(users)
      .set({ status: 'blacklisted' })
      .where(eq(users.email, 'test-operator@example.test'));
    const freshCode1 = await computeTotpCodeAtStep(secret, stepNow);
    const disabledRes = await app.request(
      'http://127.0.0.1/api/setup/initialize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setup_secret: 'w89-setup-secret-key-123456',
          admin_email: 'test-operator@example.test',
          admin_password: 'FixtureAdminPassword123!',
          totp_code: freshCode1,
          brand_name: 'Wave89 Store',
        }),
      },
      setupEnv
    );
    expect(disabledRes.status).toBe(403);

    // 恢复 active 并提供新鲜 TOTP 后可合法续办完成初始化
    await ctx.db.update(users).set({ status: 'active' }).where(eq(users.email, 'test-operator@example.test'));
    const freshCode2 = await computeTotpCodeAtStep(secret, stepNow + 1);
    const okRes = await app.request(
      'http://127.0.0.1/api/setup/initialize',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          setup_secret: 'w89-setup-secret-key-123456',
          admin_email: 'test-operator@example.test',
          admin_password: 'FixtureAdminPassword123!',
          totp_code: freshCode2,
          brand_name: 'Wave89 Store',
        }),
      },
      setupEnv
    );
    expect(okRes.status).toBe(200);

    // PUBLIC_DEMO_MODE 下 POST /api/setup/initialize 必须被演示护盾直接拦截
    const demoApp = new Hono<AppBindings>();
    demoApp.use('/api/*', createPublicDemoGuardMiddleware());
    demoApp.all('/api/*', (c) => c.json({ ok: true }));
    const demoEnv = { APP_ENV: 'development', SANDBOX_MODE: 'true', PUBLIC_DEMO_MODE: 'true' } as Env;
    const demoBlocked = await demoApp.request(
      'http://127.0.0.1/api/setup/initialize',
      { method: 'POST' },
      demoEnv
    );
    expect(demoBlocked.status).toBe(403);
    expect(await demoBlocked.json()).toMatchObject({ code: 'DEMO_MODE_READONLY' });
  });

  it('[W89-3 & W89-4] /api/admin/overview 屏蔽 admin_totp_*/risk_*/system_initialized 内部状态键，且 PUT /api/admin/ai/config 生成无密钥泄露的结构化审计快照', async () => {
    const adminHeaders = await ctx.adminHeaders();
    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    const secret = setupRes.data.secret;
    const enableCode = await computeTotpCodeAtStep(secret, Math.floor(Date.now() / 30_000));
    await ctx.jsonRequest('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret, code: enableCode }),
    });
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'risk_emergency_mode', value: 'review_all' },
        { key: 'oauth_internal_probe', value: 'hidden' },
      ])
      .onConflictDoNothing();

    const overviewRes = await ctx.jsonRequest<{ settings: Record<string, string> }>('/api/admin/overview', {
      headers: adminHeaders,
    });
    expect(overviewRes.status).toBe(200);
    const leakedKeys = Object.keys(overviewRes.data.settings).filter(
      (k) =>
        k.startsWith('admin_totp_') ||
        k.startsWith('risk_') ||
        k.startsWith('oauth_') ||
        k.startsWith('cf_saas_') ||
        k === 'system_initialized'
    );
    expect(leakedKeys).toEqual([]);

    // 更新 AI 引擎配置并校验审计日志快照包含结构化脱敏元数据且零明文 API Key 泄露
    const rawAiKey = 'sk-w89-super-secret-llm-key-never-leak-12345';
    const aiRes = await ctx.jsonRequest('/api/admin/ai/config', {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({
        provider: 'openai_compatible',
        base_url: 'https://api.openai.com/v1',
        api_key: rawAiKey,
        model: 'gpt-5-mini',
        temperature: 0.4,
      }),
    });
    expect(aiRes.status).toBe(200);

    const logsRes = await ctx.jsonRequest<{
      logs: Array<{ action: string; afterJson: string }>;
    }>('/api/admin/audit-logs?action=ai.update.config', {
      headers: adminHeaders,
    });
    expect(logsRes.status).toBe(200);
    const hit = logsRes.data.logs.find((l) => l.action === 'ai.update.config');
    expect(hit).toBeTruthy();
    expect(hit?.afterJson).not.toContain(rawAiKey);
    expect(JSON.parse(hit?.afterJson || '{}')).toEqual({
      provider: 'openai_compatible',
      base_url: 'https://api.openai.com/v1',
      model: 'gpt-5-mini',
      temperature: 0.4,
      has_api_key: true,
      credentials_updated: true,
    });
  });
});
