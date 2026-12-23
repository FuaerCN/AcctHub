import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agents,
  oauthAuthStates,
  oauthExchangeTickets,
  siteSettings,
  tenantDomains,
  tenantSsoTickets,
  userSessions,
  users,
  userTotpVault,
  walletTransactions,
} from '../../worker/db/schema/index';
import {
  deleteCleanMemberRepo,
  revokeMemberSessionsRepo,
  updateMemberStatusRepo,
} from '../../worker/domains/admin/admin.members.repo';
import { updatePasswordAndRevokeSessionsRepo } from '../../worker/domains/auth/auth.security.repo';
import { resolveAgentTargetOrigin } from '../../worker/domains/auth/sso.service';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { computeTotpCodeAtStep } from '../../worker/infra/totp';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 64：管理端 RBAC、2FA 凭据吊销边界与分站 SSO 生产域名加固', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  it('1. 管理员开启与关闭 2FA 均原子清空在途 SSO/OAuth 票据、OAuth 绑定态与遗留步长键', async () => {
    ctx = createTestApp();
    const adminHeaders = await ctx.adminHeaders();
    const [adminRow] = await ctx.db
      .select({ id: users.id, email: users.email })
      .from(users)
      .where(eq(users.role, 'admin'))
      .limit(1);
    expect(adminRow).toBeTruthy();
    const adminId = adminRow.id;
    const futureMs = Date.now() + 300_000;

    // 预埋开启 2FA 前的在途 SSO/OAuth 票据、OAuth 绑定态与历史残余 last_step 键
    await ctx.db.insert(tenantSsoTickets).values({
      ticketHash: 'w64-sso-before-enable',
      userId: adminId,
      targetAgentId: 1,
      redirectPath: '/agent',
      expiresAt: futureMs,
    });
    await ctx.db.insert(oauthExchangeTickets).values({
      ticketHash: 'w64-oauth-before-enable',
      siteAgentId: 0,
      userId: adminId,
      redirectPath: '/',
      action: 'login',
      provider: 'github',
      expiresAt: futureMs,
    });
    await ctx.db.insert(oauthAuthStates).values({
      stateHash: 'w64-state-before-enable',
      provider: 'github',
      siteAgentId: 0,
      returnOrigin: 'https://main.example.test',
      redirectPath: '/',
      mode: 'bind',
      bindUserId: adminId,
      expiresAt: futureMs,
    });
    await ctx.db
      .insert(siteSettings)
      .values({ key: `admin_totp_last_step:${adminId}`, value: '999999999' })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: '999999999' },
      });

    const setupRes = await ctx.jsonRequest<{ secret: string }>('/api/admin/2fa/setup', {
      method: 'POST',
      headers: adminHeaders,
    });
    expect(setupRes.status).toBe(200);
    const stepNow = Math.floor(Date.now() / 30_000);
    const enableCode = await computeTotpCodeAtStep(setupRes.data.secret, stepNow);

    const enableRes = await ctx.jsonRequest<{ ok: boolean; enabled: boolean }>('/api/admin/2fa/enable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ secret: setupRes.data.secret, code: enableCode }),
    });
    expect(enableRes.status).toBe(200);
    expect(enableRes.data.enabled).toBe(true);

    // 验证开启 2FA 后在途票据、绑定态及残余 last_step 全部被原子吊销
    const [ssoAfterEnable, oauthAfterEnable, stateAfterEnable, stepAfterEnable] = await Promise.all([
      ctx.db.select().from(tenantSsoTickets).where(eq(tenantSsoTickets.userId, adminId)),
      ctx.db.select().from(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, adminId)),
      ctx.db.select().from(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, adminId)),
      ctx.db
        .select()
        .from(siteSettings)
        .where(eq(siteSettings.key, `admin_totp_last_step:${adminId}`)),
    ]);
    expect(ssoAfterEnable).toHaveLength(0);
    expect(oauthAfterEnable).toHaveLength(0);
    expect(stateAfterEnable).toHaveLength(0);
    expect(stepAfterEnable).toHaveLength(0);

    // 再次预埋关闭 2FA 前的在途 SSO/OAuth 票据与绑定态
    await ctx.db.insert(tenantSsoTickets).values({
      ticketHash: 'w64-sso-before-disable',
      userId: adminId,
      targetAgentId: 1,
      redirectPath: '/agent',
      expiresAt: futureMs,
    });
    await ctx.db.insert(oauthExchangeTickets).values({
      ticketHash: 'w64-oauth-before-disable',
      siteAgentId: 0,
      userId: adminId,
      redirectPath: '/',
      action: 'login',
      provider: 'github',
      expiresAt: futureMs,
    });
    await ctx.db.insert(oauthAuthStates).values({
      stateHash: 'w64-state-before-disable',
      provider: 'github',
      siteAgentId: 0,
      returnOrigin: 'https://main.example.test',
      redirectPath: '/',
      mode: 'bind',
      bindUserId: adminId,
      expiresAt: futureMs,
    });

    const disableCode = await computeTotpCodeAtStep(setupRes.data.secret, stepNow + 1);
    const disableRes = await ctx.jsonRequest<{ ok: boolean; enabled: boolean }>('/api/admin/2fa/disable', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ code: disableCode }),
    });
    expect(disableRes.status).toBe(200);
    expect(disableRes.data.enabled).toBe(false);

    const [ssoAfterDisable, oauthAfterDisable, stateAfterDisable] = await Promise.all([
      ctx.db.select().from(tenantSsoTickets).where(eq(tenantSsoTickets.userId, adminId)),
      ctx.db.select().from(oauthExchangeTickets).where(eq(oauthExchangeTickets.userId, adminId)),
      ctx.db.select().from(oauthAuthStates).where(eq(oauthAuthStates.bindUserId, adminId)),
    ]);
    expect(ssoAfterDisable).toHaveLength(0);
    expect(oauthAfterDisable).toHaveLength(0);
    expect(stateAfterDisable).toHaveLength(0);
  });

  it('2. 会员管理 Repo 层 SQL 原子门禁拒绝误伤管理员会话、状态、密码与物理删除，正常会员仍可操作', async () => {
    ctx = createTestApp();
    await ctx.adminHeaders();

    const [adminBefore] = await ctx.db.select().from(users).where(eq(users.role, 'admin')).limit(1);
    expect(adminBefore).toBeTruthy();
    const adminId = adminBefore.id;

    // 预埋管理员关联数据，确认 Repo 拦截时不会误删关联表
    await ctx.db.insert(userTotpVault).values({
      userId: adminId,
      issuer: 'AcctHub',
      accountName: 'ops@example.test',
      encryptedSecret: 'enc-dummy',
    });
    const sessionsBefore = await ctx.db.select().from(userSessions).where(eq(userSessions.userId, adminId));
    expect(sessionsBefore.length).toBeGreaterThan(0);

    // 直接调用底层 Repo 尝试对管理员执行高危写操作，全部必须返回 false 且数据零篡改
    expect(await revokeMemberSessionsRepo(ctx.db, adminId)).toBe(false);
    expect(await updateMemberStatusRepo(ctx.db, adminId, 'blacklisted', 'forged')).toBe(false);
    expect(await updateMemberStatusRepo(ctx.db, adminId, 'active', 'forged')).toBe(false);
    expect(await deleteCleanMemberRepo(ctx.db, adminId)).toBe(false);
    expect(
      await updatePasswordAndRevokeSessionsRepo(ctx.db, adminId, 'forged-hash', undefined, undefined, true)
    ).toBe(false);

    const [adminAfter] = await ctx.db.select().from(users).where(eq(users.id, adminId)).limit(1);
    const sessionsAfter = await ctx.db.select().from(userSessions).where(eq(userSessions.userId, adminId));
    const vaultAfter = await ctx.db.select().from(userTotpVault).where(eq(userTotpVault.userId, adminId));
    expect(adminAfter?.status).toBe(adminBefore.status);
    expect(adminAfter?.passwordHash).toBe(adminBefore.passwordHash);
    expect(adminAfter?.sessionVersion).toBe(adminBefore.sessionVersion);
    expect(sessionsAfter.length).toBe(sessionsBefore.length);
    expect(vaultAfter.length).toBe(1);

    // 正常会员仍可执行吊销会话、状态切换、代重置密码与安全删号
    const regRes = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w64-member@example.test', password: 'Password123!' }),
    });
    expect(regRes.status).toBe(200);
    const memberId = regRes.data.user.id;

    expect(await revokeMemberSessionsRepo(ctx.db, memberId)).toBe(true);
    expect(await updateMemberStatusRepo(ctx.db, memberId, 'blacklisted', 'risk')).toBe(true);
    expect(await updateMemberStatusRepo(ctx.db, memberId, 'active', '')).toBe(true);
    expect(
      await updatePasswordAndRevokeSessionsRepo(ctx.db, memberId, 'rotated-hash', undefined, undefined, true)
    ).toBe(true);
    // 沙箱模式注册默认赠送体验金及入账流水，清零后再验证无财务绑定的干净会员可被原子删号
    await ctx.db.delete(walletTransactions).where(eq(walletTransactions.userId, memberId));
    await ctx.db.update(users).set({ balance: 0 }).where(eq(users.id, memberId));
    expect(await deleteCleanMemberRepo(ctx.db, memberId)).toBe(true);
    const [deletedMember] = await ctx.db.select().from(users).where(eq(users.id, memberId)).limit(1);
    expect(deletedMember).toBeUndefined();
  });

  it('3. 分站 SSO 目标源解析在生产环境禁止生成 .localhost 跳转，开发模式保留本地回环支持', async () => {
    ctx = createTestApp();
    const [agentRow] = await ctx.db
      .insert(agents)
      .values({
        userId: 9064,
        slug: 'w64shop',
        brandName: 'Wave64 Shop',
        apiKey: 'ak_w64_shop_1',
        status: 'active',
        commissionRate: 0.1,
        markupPercent: 0,
      })
      .returning({ id: agents.id, slug: agents.slug });
    expect(agentRow).toBeTruthy();

    const [agentNoDomain] = await ctx.db
      .insert(agents)
      .values({
        userId: 9065,
        slug: 'w64bare',
        brandName: 'Wave64 Bare',
        apiKey: 'ak_w64_bare_2',
        status: 'active',
        commissionRate: 0.1,
        markupPercent: 0,
      })
      .returning({ id: agents.id, slug: agents.slug });
    expect(agentNoDomain).toBeTruthy();

    await ctx.db.insert(tenantDomains).values({
      agentId: agentRow.id,
      hostname: 'w64.example.com',
      isPrimary: 1,
      status: 'active',
    });

    const localReq = new Request('http://localhost:8787/api/auth/sso-ticket', { method: 'POST' });

    // 开发环境保持 <slug>.localhost:<port>
    const devOrigin = await resolveAgentTargetOrigin(
      { ...ctx.env, APP_ENV: 'development' },
      localReq,
      agentRow
    );
    expect(devOrigin).toBe('http://w64shop.localhost:8787');

    // 生产环境即使收到 localhost Host，也优先回退分站有效自定义主域
    const prodCustomOrigin = await resolveAgentTargetOrigin(
      { ...ctx.env, APP_ENV: 'production' },
      localReq,
      agentRow
    );
    expect(prodCustomOrigin).toBe('https://w64.example.com');

    // 生产环境无自定义主域时回退中性泛子域
    await ctx.db
      .insert(siteSettings)
      .values({ key: 'neutral_base_domain', value: 'shops.example.net' })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: 'shops.example.net' },
      });
    const prodNeutralOrigin = await resolveAgentTargetOrigin(
      { ...ctx.env, APP_ENV: 'production' },
      localReq,
      agentNoDomain
    );
    expect(prodNeutralOrigin).toBe('https://w64bare.shops.example.net');

    // 生产环境既无自定义主域也无中性泛子域时，拒绝生成 .localhost 并抛出校验错误
    await ctx.db.delete(siteSettings).where(eq(siteSettings.key, 'neutral_base_domain'));
    await expect(
      resolveAgentTargetOrigin({ ...ctx.env, APP_ENV: 'production' }, localReq, agentNoDomain)
    ).rejects.toThrow('分站尚未绑定可用独立域名');
  });
});
