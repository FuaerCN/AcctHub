import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  ipBlacklist,
  oauthAuthStates,
  siteSettings,
  tenantDomains,
  userLoginLogs,
  userOauthIdentities,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 46：分站父域劫持防线、全局策略租户域互斥、OAuth 回调黑名单与原子防锁死解绑及 SSO 审计（子域 #3）', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function seedActiveAgent(
    appCtx: TestAppContext,
    opts: {
      email: string;
      slug: string;
      maxCustomDomains?: number;
      allowOwnPayment?: number;
      allowPrivateProducts?: number;
    }
  ) {
    const [tier] = await appCtx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: `w46_tier_${opts.slug}`,
        name: `旗舰_${opts.slug}`,
        levelRank: 2,
        minRecharge: 0,
        discountRate: 0.7,
        allowCustomDomain: 1,
        maxCustomDomains: opts.maxCustomDomains ?? 3,
        allowOwnPayment: opts.allowOwnPayment ?? 1,
        allowPrivateProducts: opts.allowPrivateProducts ?? 1,
      })
      .returning();

    const reg = await appCtx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: opts.email, password: 'Password123!' }),
    });
    expect(reg.status).toBe(200);
    await appCtx.db.update(users).set({ role: 'agent' }).where(eq(users.id, reg.data.user.id));

    const [agent] = await appCtx.db
      .insert(agents)
      .values({
        userId: reg.data.user.id,
        tierId: tier.id,
        slug: opts.slug,
        brandName: `Brand ${opts.slug}`,
        apiKey: `ak_w46_${opts.slug}`,
        status: 'active',
      })
      .returning();

    const ssoRes = await appCtx.jsonRequest<{ ticket: string }>('/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(ssoRes.status).toBe(200);
    const subSession = await appCtx.jsonRequest<{ token: string }>(
      `http://${opts.slug}.localhost/api/auth/sso/exchange`,
      {
        method: 'POST',
        body: JSON.stringify({ ticket: ssoRes.data.ticket }),
      }
    );
    expect(subSession.status).toBe(200);

    return {
      mainToken: reg.data.token,
      subToken: subSession.data.token,
      userId: reg.data.user.id,
      agent,
      tier,
    };
  }

  it('1. 拦截分站绑定平台主站/CNAME/泛子域父级根域 + CF 激活自动递补主域并失效边缘缓存 + 全局策略防碰撞存量租户域 + 吊销域拒改到期时间', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'portal.accthub.example' });
    const adminAuth = await ctx.adminHeaders();

    expect(
      (
        await ctx.jsonRequest('/api/admin/saas-policy', {
          method: 'PUT',
          headers: adminAuth,
          body: JSON.stringify({
            saas_cname_target: 'edge.saas-net.example',
            neutral_base_domain: 'shops.neutral-net.example',
          }),
        })
      ).status
    ).toBe(200);

    const { subToken, agent } = await seedActiveAgent(ctx, {
      email: 'w46-dom@example.com',
      slug: 'w46dom',
    });
    const agentHost = `http://${agent.slug}.localhost`;

    // 1.1 分站试图绑定主站、CNAME 或泛子域的父级根域 -> 全部 400 硬拦截
    for (const parentDomain of ['accthub.example', 'saas-net.example', 'neutral-net.example']) {
      const res = await ctx.jsonRequest<{ error?: string }>(`${agentHost}/api/agent/domains`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${subToken}` },
        body: JSON.stringify({ hostname: parentDomain }),
      });
      expect(res.status).toBe(400);
      expect(res.data.error).toContain('保留域名');
    }

    // 1.2 开启 Cloudflare for SaaS：绑定先落 pending_dns（非主域），后续 verify 返回 active 时自动递补为主域并推进边缘缓存版本
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'cf_saas_zone_id', value: 'zone_w46' },
        { key: 'cf_saas_api_token', value: 'tok_w46' },
      ])
      .onConflictDoNothing();

    let cfStatus: 'pending' | 'active' = 'pending';
    const mockFetch = vi.fn().mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            success: true,
            result: {
              id: 'cf_w46_live',
              hostname: 'live.brand-w46.example',
              status: cfStatus,
              ssl: { status: cfStatus },
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
    );
    vi.stubGlobal('fetch', mockFetch);

    // 先手动插入一条已失效旧主域占位，确保新绑定 isPrimary=0
    const bindPending = await ctx.jsonRequest<{ domain: { id: number; status: string } }>(
      `${agentHost}/api/agent/domains`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${subToken}` },
        body: JSON.stringify({ hostname: 'live.brand-w46.example', is_primary: false }),
      }
    );
    expect(bindPending.status).toBe(200);
    expect(bindPending.data.domain.status).toBe('pending_dns');
    const domainId = bindPending.data.domain.id;
    await ctx.db.update(tenantDomains).set({ isPrimary: 0 }).where(eq(tenantDomains.id, domainId));

    cfStatus = 'active';
    const verifyRes = await ctx.jsonRequest<{ status: string }>(
      `${agentHost}/api/agent/domains/${domainId}/verify`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${subToken}` },
      }
    );
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.data.status).toBe('active');

    const [activeDomain] = await ctx.db.select().from(tenantDomains).where(eq(tenantDomains.id, domainId));
    expect(activeDomain?.status).toBe('active');
    expect(activeDomain?.isPrimary).toBe(1);

    // 验证 bootstrap 接口立即反映新激活主域名
    const bootAfterVerify = await ctx.jsonRequest<{ tenant: { primaryHostname: string | null } }>(
      `${agentHost}/api/storefront/bootstrap`
    );
    expect(bootAfterVerify.status).toBe(200);
    expect(bootAfterVerify.data.tenant.primaryHostname).toBe('live.brand-w46.example');

    // 1.3 总控试图将主站白名单、CNAME 接入域或泛子域基座设为与存量分站域名冲突 -> 全部 400 拦截
    const clashMain = await ctx.jsonRequest<{ error?: string }>('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ main_hostnames: 'portal.accthub.example, live.brand-w46.example' }),
    });
    expect(clashMain.status).toBe(400);
    expect(clashMain.data.error).toContain('live.brand-w46.example');

    const clashCname = await ctx.jsonRequest<{ error?: string }>('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_cname_target: 'brand-w46.example' }),
    });
    expect(clashCname.status).toBe(400);
    expect(clashCname.data.error).toContain('live.brand-w46.example');

    const clashNeutral = await ctx.jsonRequest<{ error?: string }>('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ neutral_base_domain: 'brand-w46.example' }),
    });
    expect(clashNeutral.status).toBe(400);
    expect(clashNeutral.data.error).toContain('live.brand-w46.example');

    // 1.4 吊销域名后，禁止通过 set_expiry 直接修改到期时间
    expect(
      (
        await ctx.jsonRequest(`/api/admin/domains/${domainId}/authorize`, {
          method: 'POST',
          headers: adminAuth,
          body: JSON.stringify({ action: 'revoke', note: '合规吊销' }),
        })
      ).status
    ).toBe(200);

    const futureExpiry = new Date(Date.now() + 86_400_000 * 30).toISOString().replace('T', ' ').slice(0, 19);
    const setExpOnRevoked = await ctx.jsonRequest<{ error?: string }>(
      `/api/admin/domains/${domainId}/authorize`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ action: 'set_expiry', expires_at: futureExpiry }),
      }
    );
    expect(setExpOnRevoked.status).toBe(409);
    expect(setExpOnRevoked.data.error).toContain('吊销');
  });

  it('2. OAuth 回调 IP 黑名单前置拦截阻断建号与铸币 + @oauth.local 并发双解绑原子 CAS 防锁死 + 暂停分站绑定管理拦截', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'main.accthub.example' });
    const { subToken, agent } = await seedActiveAgent(ctx, {
      email: 'w46-oauth@example.com',
      slug: 'w46oauth',
    });
    const agentHost = `http://${agent.slug}.localhost`;

    // 配置分站 Google & GitHub OAuth
    const cfgRes = await ctx.jsonRequest(`${agentHost}/api/agent/oauth/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${subToken}` },
      body: JSON.stringify({
        providers: {
          google: { enabled: true, client_id: 'gid-w46', client_secret: 'gsec-w46' },
          github: { enabled: true, client_id: 'ghid-w46', client_secret: 'ghsec-w46' },
        },
      }),
    });
    expect(cfgRes.status).toBe(200);

    // 2.1 从干净 IP 发起授权，随后在回调到达前将该 IP 加入黑名单 -> 回调直接 403，不调外部 OAuth、不消费 state、不建号不发体验金
    const startRes = await ctx.jsonRequest<{ authorize_url: string }>(`${agentHost}/api/auth/oauth/start`, {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.46' },
      body: JSON.stringify({ provider: 'google', mode: 'login' }),
    });
    expect(startRes.status).toBe(200);
    const rawState = new URL(startRes.data.authorize_url).searchParams.get('state') || '';
    expect(rawState.length).toBeGreaterThan(10);

    await ctx.db.insert(ipBlacklist).values({
      ipPattern: '198.51.100.46',
      reason: 'Wave46 回调拦截测试',
    });

    const usersBefore = await ctx.db.select().from(users);
    const txBefore = await ctx.db.select().from(walletTransactions);
    const mockFetch = vi.fn();
    vi.stubGlobal('fetch', mockFetch);

    const cbRes = await ctx.request(
      `${agentHost}/api/auth/oauth/google/callback?code=fake_code&state=${encodeURIComponent(rawState)}`,
      { headers: { 'CF-Connecting-IP': '198.51.100.46' } }
    );
    expect(cbRes.status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
    expect((await ctx.db.select().from(users)).length).toBe(usersBefore.length);
    expect((await ctx.db.select().from(walletTransactions)).length).toBe(txBefore.length);
    const activeStates = await ctx.db
      .select()
      .from(oauthAuthStates)
      .where(eq(oauthAuthStates.siteAgentId, agent.id));
    expect(activeStates.some((s) => s.usedAt === null)).toBe(true);

    // 2.2 @oauth.local 会员同时绑定 google + github，高并发双解绑单语句 CAS 严格保底保留 1 个绑定
    const [oauthUser] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: agent.id,
        email: 'google_w46lock@oauth.local',
        displayName: 'OAuth Only Member',
        passwordHash: 'pbkdf2$100000$00$00',
        role: 'user',
        status: 'active',
        balance: 0,
      })
      .returning();

    await ctx.db.insert(userOauthIdentities).values([
      {
        siteAgentId: agent.id,
        userId: oauthUser.id,
        provider: 'google',
        providerUserId: 'g-uid-46',
        email: 'g46@example.com',
        nickname: 'G46',
      },
      {
        siteAgentId: agent.id,
        userId: oauthUser.id,
        provider: 'github',
        providerUserId: 'gh-uid-46',
        email: 'gh46@example.com',
        nickname: 'GH46',
      },
    ]);

    const memberToken = await issueAuthSession(
      ctx.db,
      ctx.env,
      {
        id: oauthUser.id,
        role: oauthUser.role,
        siteAgentId: oauthUser.siteAgentId,
        sessionVersion: oauthUser.sessionVersion,
      },
      agent.id
    );

    const [unbindG, unbindGh] = await Promise.all([
      ctx.jsonRequest<{ ok?: boolean; error?: string }>(`${agentHost}/api/auth/oauth/bindings/google`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${memberToken}` },
      }),
      ctx.jsonRequest<{ ok?: boolean; error?: string }>(`${agentHost}/api/auth/oauth/bindings/github`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${memberToken}` },
      }),
    ]);

    const statuses = [unbindG.status, unbindGh.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const remainingBindings = await ctx.db
      .select()
      .from(userOauthIdentities)
      .where(
        and(eq(userOauthIdentities.userId, oauthUser.id), eq(userOauthIdentities.siteAgentId, agent.id))
      );
    expect(remainingBindings).toHaveLength(1);

    // 2.3 暂停分站营业后，OAuth 绑定查询与解绑接口均返回 403
    await ctx.db.update(agents).set({ status: 'suspended' }).where(eq(agents.id, agent.id));

    const listSuspended = await ctx.jsonRequest<{ error?: string }>(`${agentHost}/api/auth/oauth/bindings`, {
      headers: { Authorization: `Bearer ${memberToken}` },
    });
    expect(listSuspended.status).toBe(403);
    expect(listSuspended.data.error).toContain('暂停营业');

    const unbindSuspended = await ctx.jsonRequest<{ error?: string }>(
      `${agentHost}/api/auth/oauth/bindings/${remainingBindings[0].provider}`,
      {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${memberToken}` },
      }
    );
    expect(unbindSuspended.status).toBe(403);
    expect(unbindSuspended.data.error).toContain('暂停营业');
  });

  it('3. 跨站 SSO 核销写入 login_logs 审计日志 + ALLOWED_ORIGINS FQDN 尾点 CORS 规范化 + 分站直收插件配置推进边缘缓存', async () => {
    ctx = createTestApp({
      MAIN_HOSTNAMES: 'main.accthub.example',
      ALLOWED_ORIGINS: 'https://main.accthub.example/',
    });

    // 3.1 ALLOWED_ORIGINS 匹配带 FQDN 尾点与大小写变体的 Origin，拒绝非白名单源
    const corsOk = await ctx.request('https://main.accthub.example/api/storefront/bootstrap', {
      headers: { Origin: 'https://MAIN.ACCTHUB.EXAMPLE.' },
    });
    expect(corsOk.headers.get('Access-Control-Allow-Origin')).toBe('https://MAIN.ACCTHUB.EXAMPLE.');

    const corsDenied = await ctx.request('https://main.accthub.example/api/storefront/bootstrap', {
      headers: { Origin: 'https://evil.example' },
    });
    expect(corsDenied.headers.get('Access-Control-Allow-Origin')).toBeNull();

    // 3.2 跨站 SSO 核销记录 login_logs 审计轨迹
    const { mainToken, subToken, userId, agent } = await seedActiveAgent(ctx, {
      email: 'w46-sso@example.com',
      slug: 'w46sso',
    });

    const ssoIssue = await ctx.jsonRequest<{ ticket: string }>('/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mainToken}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(ssoIssue.status).toBe(200);

    const ssoExchange = await ctx.jsonRequest<{ ok: boolean }>(
      `http://${agent.slug}.localhost/api/auth/sso/exchange`,
      {
        method: 'POST',
        headers: {
          'CF-Connecting-IP': '203.0.113.46',
          'User-Agent': 'Wave46-SSO-Audit-Agent/1.0',
        },
        body: JSON.stringify({ ticket: ssoIssue.data.ticket }),
      }
    );
    expect(ssoExchange.status).toBe(200);

    const logs = await ctx.db.select().from(userLoginLogs).where(eq(userLoginLogs.userId, userId));
    expect(logs.some((l) => l.ip === '203.0.113.46' && l.userAgent.includes('Wave46-SSO-Audit-Agent'))).toBe(
      true
    );

    // 3.3 开启全局自有收款并更新分站直收支付插件 -> 立即反映至分站 bootstrap 支付方式列表
    await ctx.db
      .insert(siteSettings)
      .values({ key: 'saas_allow_own_payment_global', value: '1' })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value: '1' } });

    const updPlugin = await ctx.jsonRequest<{ ok: boolean }>(
      `http://${agent.slug}.localhost/api/agent/payment-plugins/epay`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${subToken}` },
        body: JSON.stringify({
          enabled: true,
          config: { gateway_url: 'https://pay.w46.example', pid: '10046', key: 'sec_w46', fee_rate_pct: 2 },
        }),
      }
    );
    expect(updPlugin.status).toBe(200);
    const bootPay = await ctx.jsonRequest<{
      tenant_payment_methods: Array<{ id: string; is_tenant_own?: boolean; fee_rate_pct?: number }>;
    }>(`http://${agent.slug}.localhost/api/storefront/bootstrap`);
    expect(bootPay.status).toBe(200);
    expect(
      bootPay.data.tenant_payment_methods.some(
        (m) => m.id === 'epay' && m.is_tenant_own === true && m.fee_rate_pct === 2
      )
    ).toBe(true);
  });
});
