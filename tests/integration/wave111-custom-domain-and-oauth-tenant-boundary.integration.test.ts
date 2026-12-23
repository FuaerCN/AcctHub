import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  tenantDomains,
  tenantSsoTickets,
  userOauthIdentities,
  users,
} from '../../worker/db/schema/index';
import { getAdminSaasPolicy, updateAdminSaasPolicy } from '../../worker/domains/admin/admin.saas.service';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { exchangeTenantSsoTicket, issueTenantSsoTicket } from '../../worker/domains/auth/sso.service';
import * as oauthProviders from '../../worker/domains/oauth/oauth.providers';
import {
  findOAuthIdentityByUnionIdRepo,
  insertOAuthStateRepo,
  saveOAuthConfigsByOwnerRepo,
  upsertUserOAuthIdentityRepo,
} from '../../worker/domains/oauth/oauth.repo';
import { handleOAuthCallback } from '../../worker/domains/oauth/oauth.service';
import type { TenantContext } from '../../worker/env';
import { sha256Hex } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 111：分站自定义域名与 OAuth 租户边界（union_id 原子防并发跨号劫持、SaaS 策略防半写污染与 SSO 域名复核）', () => {
  let ctx: TestAppContext;

  beforeEach(async () => {
    ctx = await createTestApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  function makeSubTenant(agent: { id: number; userId: number; slug: string }, host: string): TenantContext {
    return {
      isSubAgent: true,
      isSuspended: false,
      agentId: agent.id,
      ownerUserId: agent.userId,
      slug: agent.slug,
      brandName: agent.slug,
      brandTagline: '',
      supportLabel: null,
      supportUrl: null,
      supportNote: null,
      announcementBanner: null,
      markupPercent: 0,
      commissionRate: 0,
      resolvedVia: 'custom_domain',
      matchedHostname: host,
    };
  }

  it('1. upsertUserOAuthIdentityRepo 在单条 SQL 内原子拦截同站点同生态跨账号 union_id 冲突，同时保持跨租户完全隔离', async () => {
    const [uA, uB, uC] = await ctx.db
      .insert(users)
      .values([
        { siteAgentId: 1, email: 'w111-a@example.com', passwordHash: 'h', displayName: 'A' },
        { siteAgentId: 1, email: 'w111-b@example.com', passwordHash: 'h', displayName: 'B' },
        { siteAgentId: 2, email: 'w111-c@example.com', passwordHash: 'h', displayName: 'C' },
      ])
      .returning();

    // 站点 1 用户 A 绑定 wechat_open (union_id = U_W111_SHARED)
    expect(
      await upsertUserOAuthIdentityRepo(ctx.db, {
        siteAgentId: 1,
        userId: uA.id,
        provider: 'wechat_open',
        providerUserId: 'open_A',
        unionId: 'U_W111_SHARED',
        nickname: 'UserA',
      })
    ).toBe(uA.id);

    // 站点 1 用户 B 并发尝试以 wechat_mp 绑定同一 union_id -> SQL 原子拦截返回 null，不落库
    expect(
      await upsertUserOAuthIdentityRepo(ctx.db, {
        siteAgentId: 1,
        userId: uB.id,
        provider: 'wechat_mp',
        providerUserId: 'mp_B',
        unionId: 'U_W111_SHARED',
        nickname: 'UserB',
      })
    ).toBeNull();

    const leakedB = await ctx.db
      .select()
      .from(userOauthIdentities)
      .where(and(eq(userOauthIdentities.siteAgentId, 1), eq(userOauthIdentities.userId, uB.id)));
    expect(leakedB).toHaveLength(0);

    // 站点 1 用户 A 本人绑定同生态 wechat_mp 允许通过
    expect(
      await upsertUserOAuthIdentityRepo(ctx.db, {
        siteAgentId: 1,
        userId: uA.id,
        provider: 'wechat_mp',
        providerUserId: 'mp_A',
        unionId: 'U_W111_SHARED',
        nickname: 'UserA-MP',
      })
    ).toBe(uA.id);

    // 站点 2 用户 C 绑定相同 union_id（不同租户）完全独立互不干扰
    expect(
      await upsertUserOAuthIdentityRepo(ctx.db, {
        siteAgentId: 2,
        userId: uC.id,
        provider: 'wechat_mp',
        providerUserId: 'mp_C',
        unionId: 'U_W111_SHARED',
        nickname: 'UserC',
      })
    ).toBe(uC.id);

    const site1Owner = await findOAuthIdentityByUnionIdRepo(ctx.db, 1, 'wechat_mp', 'U_W111_SHARED');
    const site2Owner = await findOAuthIdentityByUnionIdRepo(ctx.db, 2, 'wechat_open', 'U_W111_SHARED');
    expect(site1Owner?.userId).toBe(uA.id);
    expect(site2Owner?.userId).toBe(uC.id);
  });

  it('2. OAuth bind 模式在外部换取资料窗口内发生 union_id 并发抢绑时，拒绝落库并精确回跳冲突提示', async () => {
    const [owner] = await ctx.db
      .insert(users)
      .values({ email: 'w111-owner@example.com', passwordHash: 'h', displayName: 'Owner', role: 'agent' })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        slug: 'w111shop',
        brandName: 'W111 Shop',
        status: 'active',
        apiKeyHash: 'hash-w111-1',
        apiKey: 'ah_w111',
      })
      .returning();
    const [uA, uB] = await ctx.db
      .insert(users)
      .values([
        { siteAgentId: agent.id, email: 'w111-bind-a@example.com', passwordHash: 'h', displayName: 'BindA' },
        { siteAgentId: agent.id, email: 'w111-bind-b@example.com', passwordHash: 'h', displayName: 'BindB' },
      ])
      .returning();

    await saveOAuthConfigsByOwnerRepo(ctx.env, ctx.db, agent.id, {
      callback_base_url: `http://${agent.slug}.localhost`,
      providers: {
        wechat_mp: { enabled: true, client_id: 'wx-mp-id', client_secret: 'wx-mp-secret' },
      },
    });

    const rawState = 'oas_w111_bind_race_state';
    await insertOAuthStateRepo(ctx.db, {
      stateHash: await sha256Hex(rawState),
      provider: 'wechat_mp',
      siteAgentId: agent.id,
      returnOrigin: `http://${agent.slug}.localhost`,
      redirectPath: '/account',
      mode: 'bind',
      bindUserId: uB.id,
      codeVerifier: 'verifier_w111',
      referralCode: '',
      expiresAt: Date.now() + 60_000,
    });

    // 模拟在换取微信资料期间，同站用户 A 抢先完成 wechat_open 同 union_id 绑定
    vi.spyOn(oauthProviders, 'fetchOAuthUserProfile').mockImplementation(async () => {
      await upsertUserOAuthIdentityRepo(ctx.db, {
        siteAgentId: agent.id,
        userId: uA.id,
        provider: 'wechat_open',
        providerUserId: 'wx_open_winner',
        unionId: 'U_W111_RACE',
        nickname: 'WinnerA',
      });
      return {
        provider: 'wechat_mp',
        providerUserId: 'wx_mp_loser',
        unionId: 'U_W111_RACE',
        email: '',
        emailVerified: false,
        nickname: 'LoserB',
        avatarUrl: '',
      };
    });

    const tenant = makeSubTenant(agent, `${agent.slug}.localhost`);
    const req = new Request(
      `http://${agent.slug}.localhost/api/auth/oauth/wechat_mp/callback?code=c1&state=${rawState}`
    );
    const redirectUrl = await handleOAuthCallback(ctx.env, req, tenant, 'wechat_mp', 'c1', rawState);
    const parsed = new URL(redirectUrl);
    expect(parsed.origin).toBe(`http://${agent.slug}.localhost`);
    expect(parsed.searchParams.get('error')).toBe('该第三方关联身份已被本站其他会员绑定');

    const bRows = await ctx.db
      .select()
      .from(userOauthIdentities)
      .where(and(eq(userOauthIdentities.siteAgentId, agent.id), eq(userOauthIdentities.userId, uB.id)));
    expect(bRows).toHaveLength(0);
  });

  it('3. updateAdminSaasPolicy 在域名冲突前置校验失败时零半写落库，不污染全局收款/私有商品/抽成策略', async () => {
    const [owner] = await ctx.db
      .insert(users)
      .values({ email: 'w111-saas@example.com', passwordHash: 'h', displayName: 'SaasOwner', role: 'agent' })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        slug: 'w111saas',
        brandName: 'W111 SaaS',
        status: 'active',
        apiKeyHash: 'hash-w111-2',
        apiKey: 'ah_w111_2',
      })
      .returning();
    await ctx.db.insert(tenantDomains).values({
      agentId: agent.id,
      hostname: 'shop.w111-conflict.example.com',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      verificationToken: 'accthub-verify=w111',
      cfHostnameId: '',
      sslStatus: 'active',
      errorMessage: '',
    });

    // 先写入已知合法的全局开关与费率
    await updateAdminSaasPolicy(ctx.env, {
      saas_allow_own_payment_global: true,
      saas_allow_private_products_global: true,
      private_product_platform_fee_pct: 5,
    });

    // 提交包含冲突 neutral_base_domain 的混合更新请求（不带 main_hostnames）
    await expect(
      updateAdminSaasPolicy(ctx.env, {
        saas_allow_own_payment_global: false,
        private_product_platform_fee_pct: 25,
        neutral_base_domain: 'w111-conflict.example.com',
      })
    ).rejects.toMatchObject({ status: 400 });

    // 验证前置校验阻断了全部写库，既有全局开关与抽成比例毫发无损
    const after = await getAdminSaasPolicy(ctx.env);
    expect(after.saas_allow_own_payment_global).toBe(true);
    expect(after.saas_allow_private_products_global).toBe(true);
    expect(after.private_product_platform_fee_pct).toBe(5);
    expect(after.neutral_base_domain).toBe('');
  });

  it('4. exchangeTenantSsoTicket 在核销前复核请求 Origin 归属：已吊销独立域名被 403 拦截且不误烧一次性票据，改用有效域名可正常核销', async () => {
    const [owner] = await ctx.db
      .insert(users)
      .values({ email: 'w111-sso@example.com', passwordHash: 'h', displayName: 'SsoOwner', role: 'agent' })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        slug: 'w111sso',
        brandName: 'W111 SSO',
        status: 'active',
        apiKeyHash: 'hash-w111-3',
        apiKey: 'ah_w111_3',
      })
      .returning();
    const [domain] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId: agent.id,
        hostname: 'vip.w111-sso.example.com',
        domainType: 'custom',
        isPrimary: 1,
        authMode: 'manual_approval',
        status: 'active',
        verificationToken: 'accthub-verify=w111sso',
        cfHostnameId: '',
        sslStatus: 'active',
        errorMessage: '',
      })
      .returning();

    const mainToken = await issueAuthSession(
      ctx.db,
      ctx.env,
      { id: owner.id, role: 'agent', siteAgentId: 0, sessionVersion: owner.sessionVersion },
      0
    );
    const mainTenant: TenantContext = {
      isSubAgent: false,
      agentId: null,
      ownerUserId: null,
      slug: null,
      brandName: null,
      brandTagline: null,
      supportLabel: null,
      supportUrl: null,
      supportNote: null,
      announcementBanner: null,
      markupPercent: 0,
      commissionRate: 0,
      resolvedVia: 'main',
    };
    const issueReq = new Request('http://localhost/api/auth/sso/ticket', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mainToken}` },
    });
    const issued = await issueTenantSsoTicket(ctx.env, issueReq, mainTenant, '/agent');
    const ticketHash = await sha256Hex(issued.ticket);

    // 吊销独立域名后，模拟陈旧 TenantContext 在已吊销域名上尝试核销
    await ctx.db
      .update(tenantDomains)
      .set({ status: 'revoked', isPrimary: 0 })
      .where(eq(tenantDomains.id, domain.id));

    const staleTenant = makeSubTenant(agent, 'vip.w111-sso.example.com');
    const revokedReq = new Request('https://vip.w111-sso.example.com/api/auth/sso/exchange', {
      method: 'POST',
    });
    await expect(
      exchangeTenantSsoTicket(ctx.env, staleTenant, issued.ticket, revokedReq)
    ).rejects.toMatchObject({ status: 403 });

    // 验证一次性票据未被误烧
    const ticketAfterBlocked = await ctx.db
      .select()
      .from(tenantSsoTickets)
      .where(eq(tenantSsoTickets.ticketHash, ticketHash))
      .get();
    expect(ticketAfterBlocked?.usedAt).toBeNull();

    // 使用当前分站有效域名核销成功
    const validReq = new Request(`http://${agent.slug}.localhost/api/auth/sso/exchange`, {
      method: 'POST',
    });
    const exchanged = await exchangeTenantSsoTicket(
      ctx.env,
      makeSubTenant(agent, `${agent.slug}.localhost`),
      issued.ticket,
      validReq
    );
    expect(exchanged.ok).toBe(true);
    expect(exchanged.user.id).toBe(owner.id);
  });
});
