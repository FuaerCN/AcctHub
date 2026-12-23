import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agents, oauthAuthStates, tenantDomains, tenantSettings, users } from '../../worker/db/schema/index';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { issueTenantSsoTicket } from '../../worker/domains/auth/sso.service';
import { fetchOAuthUserProfile } from '../../worker/domains/oauth/oauth.providers';
import { startOAuthAuthorize } from '../../worker/domains/oauth/oauth.service';
import { adminAuthorizeDomain } from '../../worker/domains/tenant/domain-auth.service';
import type { TenantContext } from '../../worker/env';
import { isDomainExpiryPassed, normalizeDomainExpiryUtcSql } from '../../worker/infra/cloudflare-saas';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 127：分站自定义域名与 OAuth 租户边界（日历溢出校验、停业分站禁批域名、拉黑前置阻断与 WeChat 回执防漂移）', () => {
  let ctx: TestAppContext;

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

  beforeEach(async () => {
    ctx = await createTestApp();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 域名到期时间严格拒绝非法日历滚转，并统一空格+时区偏移与无时区 ISO 的 UTC 解析', () => {
    expect(() => normalizeDomainExpiryUtcSql('2026-02-31')).toThrow(/年月日时分秒/);
    expect(() => normalizeDomainExpiryUtcSql('2026-04-31 12:00:00')).toThrow(/年月日时分秒/);
    expect(() => normalizeDomainExpiryUtcSql('2026-12-31 25:00:00')).toThrow(/年月日时分秒/);

    expect(normalizeDomainExpiryUtcSql('2099-12-31 23:59:59+08:00')).toBe('2099-12-31 15:59:59');
    expect(normalizeDomainExpiryUtcSql('2099-12-31T08:00:00')).toBe('2099-12-31 08:00:00');
    expect(normalizeDomainExpiryUtcSql('2099-12-31')).toBe('2099-12-31 23:59:59');

    expect(isDomainExpiryPassed('2099-12-31 23:59:59+08:00')).toBe(false);
    expect(isDomainExpiryPassed('2026-02-31')).toBe(true);
    expect(isDomainExpiryPassed('2020-01-01 00:00:00+08:00')).toBe(true);
  });

  it('2. 总控审批自定义域名时，若所属分站已暂停则拒绝激活；分站恢复活跃后方可批准生效', async () => {
    const [adminUser] = await ctx.db
      .insert(users)
      .values({
        email: 'admin-w127@example.com',
        passwordHash: 'hash',
        displayName: 'Admin',
        role: 'admin',
      })
      .returning();
    const [ownerUser] = await ctx.db
      .insert(users)
      .values({
        email: 'owner-w127@example.com',
        passwordHash: 'hash',
        displayName: 'Owner',
        role: 'user',
      })
      .returning();
    const [suspendedAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: ownerUser.id,
        slug: 'shop-w127-susp',
        brandName: '暂停分站',
        apiKey: 'ak_w127_susp',
        status: 'suspended',
      })
      .returning();
    const [domainRow] = await ctx.db
      .insert(tenantDomains)
      .values({
        agentId: suspendedAgent.id,
        hostname: 'susp-w127.example.com',
        domainType: 'custom',
        status: 'pending_review',
        authMode: 'manual_approval',
        verificationToken: 'accthub-verify=w127',
      })
      .returning();

    await expect(
      adminAuthorizeDomain(ctx.env, adminUser.id, domainRow.id, {
        action: 'approve',
        note: '',
        expires_at: '2099-12-31 23:59:59+08:00',
      })
    ).rejects.toThrow(/分站已暂停或不存在/);

    const unchanged = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.id, domainRow.id))
      .get();
    expect(unchanged?.status).toBe('pending_review');

    // 恢复分站活跃态后，批准成功且到期时间归一化为 UTC SQL 格式
    await ctx.db.update(agents).set({ status: 'active' }).where(eq(agents.id, suspendedAgent.id));
    const approved = await adminAuthorizeDomain(ctx.env, adminUser.id, domainRow.id, {
      action: 'approve',
      note: '',
      expires_at: '2099-12-31 23:59:59+08:00',
    });
    expect(approved.status).toBe('active');
    expect(approved.domain.expires_at).toBe('2099-12-31 15:59:59');
  });

  it('3. 跨站拉黑邮箱在 SSO 签发与 OAuth 绑定发起阶段即前置拦截，且禁止借他站域名签发 SSO 票据', async () => {
    const [owner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'shared-w127@example.com',
        passwordHash: 'hash',
        displayName: '站长A',
        role: 'user',
        status: 'active',
      })
      .returning();
    const [agentA] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        slug: 'agent-a-w127',
        brandName: '分站A',
        apiKey: 'ak_w127_a',
        status: 'active',
      })
      .returning();
    const [otherOwner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'other-w127@example.com',
        passwordHash: 'hash',
        displayName: '站长B',
        role: 'user',
        status: 'active',
      })
      .returning();
    const [agentB] = await ctx.db
      .insert(agents)
      .values({
        userId: otherOwner.id,
        slug: 'agent-b-w127',
        brandName: '分站B',
        apiKey: 'ak_w127_b',
        status: 'active',
      })
      .returning();

    const foreignToken = await issueAuthSession(
      ctx.db,
      ctx.env,
      { id: owner.id, role: owner.role, siteAgentId: 0, sessionVersion: owner.sessionVersion },
      agentB.id
    );

    // 3a. 即使持有他站域名上下文会话，也禁止借他站域名签发 A 的 SSO 票据
    const foreignTenant: TenantContext = {
      ...mainTenant,
      isSubAgent: true,
      agentId: agentB.id,
      ownerUserId: owner.id,
      slug: agentB.slug,
      resolvedVia: 'local_subdomain',
    };
    const foreignReq = new Request(`http://${agentB.slug}.localhost/api/auth/sso/ticket`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${foreignToken}` },
    });
    await expect(issueTenantSsoTicket(ctx.env, foreignReq, foreignTenant)).rejects.toThrow(
      /主站或所属分站域名/
    );

    const token = await issueAuthSession(
      ctx.db,
      ctx.env,
      { id: owner.id, role: owner.role, siteAgentId: 0, sessionVersion: owner.sessionVersion },
      0
    );

    // 3b. 同邮箱在另一站点被拉黑后，主站活跃会话发起 SSO 签发与 OAuth 绑定均被前置拦截
    await ctx.db.insert(users).values({
      siteAgentId: agentA.id,
      email: 'shared-w127@example.com',
      passwordHash: 'hash',
      displayName: '黑名单同邮账号',
      role: 'user',
      status: 'blacklisted',
    });

    const mainSsoReq = new Request('http://localhost/api/auth/sso/ticket', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    await expect(issueTenantSsoTicket(ctx.env, mainSsoReq, mainTenant)).rejects.toThrow(/请先登录账号/);

    await ctx.db.insert(tenantSettings).values({
      ownerAgentId: 0,
      key: 'oauth_provider_google',
      value: JSON.stringify({
        enabled: true,
        client_id: 'gid-w127',
        client_secret_enc: await encryptSecret(ctx.env, 'gsec-w127'),
      }),
    });

    const bindReq = new Request('http://localhost/api/auth/oauth/start', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
    });
    await expect(
      startOAuthAuthorize(ctx.env, bindReq, mainTenant, {
        provider: 'google',
        mode: 'bind',
      })
    ).rejects.toThrow(/绑定第三方账号前请先登录/);

    const states = await ctx.db.select().from(oauthAuthStates);
    expect(states).toHaveLength(0);
  });

  it('4. OAuth 用户画像拉取严禁空白 providerUserId 及微信 openid/unionid 回执漂移', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    // 4a. 微信 token.openid 与 userinfo.openid 不一致 -> 立即拦截
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'wx-tok', openid: 'wx_open_A', unionid: 'u_A' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ openid: 'wx_open_B', unionid: 'u_A', nickname: 'Spoof' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(
      fetchOAuthUserProfile({
        creds: { provider: 'wechat_open', enabled: true, clientId: 'wxid', clientSecret: 'wxsec' },
        code: 'code-1',
        redirectUri: 'https://shop.example.com/api/auth/oauth/wechat_open/callback',
        codeVerifier: 'v1',
      })
    ).rejects.toThrow(/微信用户身份回执与授权令牌不一致/);

    // 4b. 微信 token.unionid 与 userinfo.unionid 不一致 -> 立即拦截
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'wx-tok', openid: 'wx_open_A', unionid: 'u_A' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ openid: 'wx_open_A', unionid: 'u_B', nickname: 'Spoof' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(
      fetchOAuthUserProfile({
        creds: { provider: 'wechat_mp', enabled: true, clientId: 'wxid', clientSecret: 'wxsec' },
        code: 'code-2',
        redirectUri: 'https://shop.example.com/api/auth/oauth/wechat_mp/callback',
        codeVerifier: 'v2',
      })
    ).rejects.toThrow(/UnionID 回执与授权令牌不一致/);

    // 4c. Google 返回纯空白 sub -> 立即拒绝
    fetchSpy
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: 'g-tok' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ sub: '   ', email: 'a@example.com', email_verified: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      );

    await expect(
      fetchOAuthUserProfile({
        creds: { provider: 'google', enabled: true, clientId: 'gid', clientSecret: 'gsec' },
        code: 'code-3',
        redirectUri: 'https://shop.example.com/api/auth/oauth/google/callback',
        codeVerifier: 'v3',
      })
    ).rejects.toThrow(/获取 Google 用户信息失败/);
  });
});
