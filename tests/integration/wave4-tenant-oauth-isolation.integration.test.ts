import { and, eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  siteSettings,
  tenantDomains,
  userOauthIdentities,
  users,
} from '../../worker/db/schema/index';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 4 对抗回归：分站自定义域名 FQDN 边界、OAuth 租户回调归属、Pre-ATO 防护与分站会话防逃逸', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp({ MAIN_HOSTNAMES: 'main.accthub.example' });
    adminAuth = await ctx.adminHeaders();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  async function seedActiveAgent(email: string, slug: string, customHost?: string) {
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: `tier_${slug}`,
        name: `旗舰_${slug}`,
        levelRank: 2,
        minRecharge: 0,
        discountRate: 0.8,
        allowCustomDomain: 1,
        maxCustomDomains: 3,
      })
      .returning();

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password: 'Password123!' }),
    });
    expect(reg.status).toBe(200);
    await ctx.db.update(users).set({ role: 'agent' }).where(eq(users.id, reg.data.user.id));

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: reg.data.user.id,
        tierId: tier.id,
        slug,
        brandName: `Brand ${slug}`,
        apiKey: `ak_${slug}_wave4`,
        status: 'active',
      })
      .returning();

    if (customHost) {
      await ctx.db.insert(tenantDomains).values({
        agentId: agent.id,
        hostname: customHost,
        domainType: 'custom',
        isPrimary: 1,
        authMode: 'manual_approval',
        status: 'active',
        sslStatus: 'active',
      });
    }

    return { token: reg.data.token, userId: reg.data.user.id, agent };
  }

  it('1. FQDN 尾部点号反绕过 + 主站子域/本地保留域禁绑 + 吊销域名不可设主域/重绑/同步解禁', async () => {
    const { token: agentToken, agent } = await seedActiveAgent('w4-domain@example.com', 'w4shop');
    const agentHost = `http://${agent.slug}.localhost`;

    // 配置中性 CNAME 接入域（故意带尾部点号测试归一化）
    await ctx.db.insert(siteSettings).values({
      key: 'saas_cname_target',
      value: 'ingress.neutral-edge.test.',
    });

    // 1.1 带尾部点号直接访问 CNAME 接入域仍被 404 反溯源拦截
    const cnameTrailingDot = await ctx.request('https://ingress.neutral-edge.test./api/health');
    expect(cnameTrailingDot.status).toBe(404);

    // 1.2 禁止绑定主站子域名与 .localhost 保留域名
    const bindMainSub = await ctx.jsonRequest(`${agentHost}/api/agent/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ hostname: 'evil.main.accthub.example' }),
    });
    expect(bindMainSub.status).toBe(400);

    const bindLocalSub = await ctx.jsonRequest(`${agentHost}/api/agent/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ hostname: 'hijack.localhost' }),
    });
    expect(bindLocalSub.status).toBe(400);

    // 1.3 绑定独立域名并吊销后：尾部点号访问仍 403、不可设主域(403)、不可重绑(403)、管理员 sync 不可覆盖吊销(409)
    const bindRes = await ctx.jsonRequest<{ domain: { id: number } }>(`${agentHost}/api/agent/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ hostname: 'revoked-shop.example.com' }),
    });
    expect(bindRes.status).toBe(200);
    const domainId = bindRes.data.domain.id;

    const revokeRes = await ctx.jsonRequest(`/api/admin/domains/${domainId}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'revoke', note: '违规测试吊销' }),
    });
    expect(revokeRes.status).toBe(200);

    // 即使清空主站白名单，带尾部点号访问已吊销域仍必须 403，不会静默回落主站
    const noWhitelistCtx = createTestApp({ MAIN_HOSTNAMES: '' });
    try {
      const [ag2] = await noWhitelistCtx.db
        .insert(agents)
        .values({
          userId: 1,
          slug: 'rev2',
          brandName: 'Rev2',
          apiKey: 'ak_rev2',
          status: 'active',
        })
        .returning();
      await noWhitelistCtx.db.insert(tenantDomains).values({
        agentId: ag2.id,
        hostname: 'revoked-dot.example.com',
        domainType: 'custom',
        status: 'revoked',
      });
      const dotBlocked = await noWhitelistCtx.jsonRequest<{ code?: string }>(
        'https://revoked-dot.example.com./api/storefront/bootstrap'
      );
      expect(dotBlocked.status).toBe(403);
      expect(dotBlocked.data.code).toBe('UNAUTHORIZED_DOMAIN');
    } finally {
      noWhitelistCtx.close();
    }

    const setPrimaryRevoked = await ctx.jsonRequest(`${agentHost}/api/agent/domains/${domainId}/primary`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    expect(setPrimaryRevoked.status).toBe(403);

    const rebindRevoked = await ctx.jsonRequest(`${agentHost}/api/agent/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ hostname: 'revoked-shop.example.com' }),
    });
    expect(rebindRevoked.status).toBe(403);

    const syncRevoked = await ctx.jsonRequest(`/api/admin/domains/${domainId}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'sync' }),
    });
    expect(syncRevoked.status).toBe(409);
  });

  it('2. OAuth callback_base_url 租户归属强校验：阻断外域/跨分站/未激活域名劫持授权码', async () => {
    const a = await seedActiveAgent('w4-oa-a@example.com', 'oaa', 'shop-a.example.com');
    await seedActiveAgent('w4-oa-b@example.com', 'oab', 'shop-b.example.com');

    // 为 A 增加一个未审批域名
    await ctx.db.insert(tenantDomains).values({
      agentId: a.agent.id,
      hostname: 'pending-a.example.com',
      domainType: 'custom',
      status: 'pending_review',
    });

    const aOrigin = 'https://shop-a.example.com';
    const aHeaders = { Authorization: `Bearer ${a.token}` };

    // 分站 A 严禁配置外域、主站域、B 分站域或未审批域名作为 callback_base_url
    for (const badBase of [
      'https://evil-attacker.example.com',
      'https://main.accthub.example',
      'https://shop-b.example.com',
      'https://pending-a.example.com',
    ]) {
      const res = await ctx.jsonRequest(`${aOrigin}/api/agent/oauth/config`, {
        method: 'PUT',
        headers: aHeaders,
        body: JSON.stringify({ callback_base_url: badBase, providers: {} }),
      });
      expect(res.status).toBe(403);
    }

    // 分站 A 配置自己已激活的独立域名放行
    const okSub = await ctx.jsonRequest<{ callback_base_url: string }>(`${aOrigin}/api/agent/oauth/config`, {
      method: 'PUT',
      headers: aHeaders,
      body: JSON.stringify({ callback_base_url: 'https://shop-a.example.com', providers: {} }),
    });
    expect(okSub.status).toBe(200);
    expect(okSub.data.callback_base_url).toBe('https://shop-a.example.com');

    // 主站严禁配置分站域名或非白名单外域作为 callback_base_url
    for (const badMainBase of ['https://shop-a.example.com', 'https://unlisted-thirdparty.example.com']) {
      const res = await ctx.jsonRequest('/api/admin/oauth/config', {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({ callback_base_url: badMainBase, providers: {} }),
      });
      expect(res.status).toBe(403);
    }

    // 主站配置白名单内的主站域名放行
    const okMain = await ctx.jsonRequest<{ callback_base_url: string }>('/api/admin/oauth/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ callback_base_url: 'https://main.accthub.example', providers: {} }),
    });
    expect(okMain.status).toBe(200);
    expect(okMain.data.callback_base_url).toBe('https://main.accthub.example');
  });

  it('3. OAuth 未验证邮箱防 Pre-ATO 抢注 + bind 黑名单/UnionID 冲突拦截 + 绑定列表/解绑按租户严格隔离', async () => {
    const sub = await seedActiveAgent('w4-owner@example.com', 'w4sub', 'sub-oauth.example.com');

    // 配置主站 GitHub + 微信双端
    await ctx.jsonRequest('/api/admin/oauth/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        providers: {
          github: { enabled: true, client_id: 'GH_MAIN', client_secret: 'GH_MAIN_SEC' },
          wechat_open: { enabled: true, client_id: 'WX_PC', client_secret: 'WX_PC_SEC' },
          wechat_mp: { enabled: true, client_id: 'WX_MP', client_secret: 'WX_MP_SEC' },
        },
      }),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('github.com/login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'gh_unverified_tok' }), { status: 200 });
        }
        if (url.includes('api.github.com/user/emails')) {
          return new Response(
            JSON.stringify([{ email: 'victim-ceo@corp.example', primary: true, verified: false }]),
            { status: 200 }
          );
        }
        if (url.includes('api.github.com/user')) {
          return new Response(
            JSON.stringify({ id: 778899, login: 'attacker', email: 'victim-ceo@corp.example' }),
            { status: 200 }
          );
        }
        if (url.includes('api.weixin.qq.com/sns/oauth2/access_token')) {
          return new Response(
            JSON.stringify({
              access_token: 'wx_tok',
              openid: url.includes('WX_MP') ? 'WX_MP_OPEN_CONFLICT' : 'WX_PC_OPEN_CONFLICT',
              unionid: 'SHARED_UNION_999',
            }),
            { status: 200 }
          );
        }
        if (url.includes('api.weixin.qq.com/sns/userinfo')) {
          return new Response(
            JSON.stringify({
              openid: 'WX_MP_OPEN_CONFLICT',
              unionid: 'SHARED_UNION_999',
              nickname: 'WXUser',
            }),
            { status: 200 }
          );
        }
        return new Response('{}', { status: 404 });
      })
    );

    // 3.1 未验证邮箱不可抢注真实邮箱，应强制落库为 @oauth.local
    const startGh = await ctx.jsonRequest<{ authorize_url: string }>('/api/auth/oauth/start', {
      method: 'POST',
      body: JSON.stringify({ provider: 'github', mode: 'login' }),
    });
    const stateGh = new URL(startGh.data.authorize_url).searchParams.get('state') || '';
    const cbGh = await ctx.request(
      `/api/auth/oauth/github/callback?code=c_unverified&state=${encodeURIComponent(stateGh)}`
    );
    const ticketGh = new URL(cbGh.headers.get('Location') || '').searchParams.get('ticket') || '';
    const exGh = await ctx.jsonRequest<{ user: { email: string } }>('/api/auth/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify({ ticket: ticketGh }),
    });
    expect(exGh.status).toBe(200);
    expect(exGh.data.user.email.endsWith('@oauth.local')).toBe(true);
    expect(exGh.data.user.email).not.toBe('victim-ceo@corp.example');

    // 真实受害者仍可正常注册 victim-ceo@corp.example
    const realReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'victim-ceo@corp.example', password: 'RealPassword123!' }),
    });
    expect(realReg.status).toBe(200);

    // 3.2 bind 模式：UnionID 冲突阻断 + 绑定中途被拉黑阻断
    await ctx.db.insert(userOauthIdentities).values({
      siteAgentId: 0,
      userId: sub.userId,
      provider: 'wechat_open',
      providerUserId: 'WX_PC_OPEN_CONFLICT',
      unionId: 'SHARED_UNION_999',
      email: '',
      nickname: 'OwnerWX',
    });

    const startBindConflict = await ctx.jsonRequest<{ authorize_url: string }>('/api/auth/oauth/start', {
      method: 'POST',
      headers: { Authorization: `Bearer ${realReg.data.token}` },
      body: JSON.stringify({ provider: 'wechat_mp', mode: 'bind' }),
    });
    const stateConflict = new URL(startBindConflict.data.authorize_url).searchParams.get('state') || '';
    const cbConflict = await ctx.request(
      `/api/auth/oauth/wechat_mp/callback?code=wx_c&state=${encodeURIComponent(stateConflict)}`
    );
    const locConflict = new URL(cbConflict.headers.get('Location') || '');
    expect(locConflict.searchParams.get('ticket')).toBeNull();
    expect(locConflict.searchParams.get('error')).toContain('已被本站其他会员绑定');

    // 发起绑定后账号被拉黑 -> 回调必须拦截
    const startBindBlack = await ctx.jsonRequest<{ authorize_url: string }>('/api/auth/oauth/start', {
      method: 'POST',
      headers: { Authorization: `Bearer ${realReg.data.token}` },
      body: JSON.stringify({ provider: 'github', mode: 'bind' }),
    });
    const stateBlack = new URL(startBindBlack.data.authorize_url).searchParams.get('state') || '';
    await ctx.db.update(users).set({ status: 'blacklisted' }).where(eq(users.id, realReg.data.user.id));
    const cbBlack = await ctx.request(
      `/api/auth/oauth/github/callback?code=gh_b&state=${encodeURIComponent(stateBlack)}`
    );
    const locBlack = new URL(cbBlack.headers.get('Location') || '');
    expect(locBlack.searchParams.get('ticket')).toBeNull();
    expect(locBlack.searchParams.get('error')).toMatch(/拉黑|黑名单/);

    // 3.3 绑定列表与解绑严格按 siteAgentId 隔离（分站解绑不会误删主站绑定）
    await ctx.db.insert(userOauthIdentities).values([
      {
        siteAgentId: 0,
        userId: sub.userId,
        provider: 'google',
        providerUserId: 'G_MAIN_OWNER',
        unionId: '',
        email: 'w4-owner@example.com',
        nickname: 'MainG',
      },
      {
        siteAgentId: sub.agent.id,
        userId: sub.userId,
        provider: 'google',
        providerUserId: 'G_SUB_OWNER',
        unionId: '',
        email: 'w4-owner@example.com',
        nickname: 'SubG',
      },
    ]);

    const subBindings = await ctx.jsonRequest<{ bindings: Array<{ provider: string; nickname: string }> }>(
      'https://sub-oauth.example.com/api/auth/oauth/bindings',
      { headers: { Authorization: `Bearer ${sub.token}` } }
    );
    expect(subBindings.status).toBe(200);
    expect(subBindings.data.bindings).toEqual([
      expect.objectContaining({ provider: 'google', nickname: 'SubG' }),
    ]);

    const delSubBinding = await ctx.jsonRequest(
      'https://sub-oauth.example.com/api/auth/oauth/bindings/google',
      { method: 'DELETE', headers: { Authorization: `Bearer ${sub.token}` } }
    );
    expect(delSubBinding.status).toBe(200);

    // 主站的 google 绑定必须完好无损
    const mainGoogleRows = await ctx.db
      .select()
      .from(userOauthIdentities)
      .where(
        and(
          eq(userOauthIdentities.userId, sub.userId),
          eq(userOauthIdentities.siteAgentId, 0),
          eq(userOauthIdentities.provider, 'google')
        )
      );
    expect(mainGoogleRows).toHaveLength(1);
  });

  it('4. 分站独立会话令牌（login_site_agent_id > 0）严禁跨站逃逸回主站或其他分站', async () => {
    const a = await seedActiveAgent('w4-sso-a@example.com', 'ssoa');
    const b = await seedActiveAgent('w4-sso-b@example.com', 'ssob');

    // 在主站签发 A 分站 SSO 票据并在 A 分站核销，拿到分站专属会话令牌
    const issued = await ctx.jsonRequest<{ ticket: string }>('http://localhost/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${a.token}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(issued.status).toBe(200);

    const ex = await ctx.jsonRequest<{ token: string }>(
      `http://${a.agent.slug}.localhost/api/auth/sso/exchange`,
      {
        method: 'POST',
        body: JSON.stringify({ ticket: issued.data.ticket }),
      }
    );
    expect(ex.status).toBe(200);
    const subSiteToken = ex.data.token;

    // 在 A 分站自身域名下有效
    const meOnA = await ctx.jsonRequest<{ user: { id: number } | null }>(
      `http://${a.agent.slug}.localhost/api/auth/me`,
      { headers: { Authorization: `Bearer ${subSiteToken}` } }
    );
    expect(meOnA.status).toBe(200);
    expect(meOnA.data.user?.id).toBe(a.userId);

    // 拿着分站 A 签发的令牌逃逸回主站 -> 必须返回 user: null
    const meOnMain = await ctx.jsonRequest<{ user: unknown }>('http://localhost/api/auth/me', {
      headers: { Authorization: `Bearer ${subSiteToken}` },
    });
    expect(meOnMain.status).toBe(200);
    expect(meOnMain.data.user).toBeNull();

    // 拿着分站 A 签发的令牌访问分站 B -> 必须返回 user: null
    const meOnB = await ctx.jsonRequest<{ user: unknown }>(`http://${b.agent.slug}.localhost/api/auth/me`, {
      headers: { Authorization: `Bearer ${subSiteToken}` },
    });
    expect(meOnB.status).toBe(200);
    expect(meOnB.data.user).toBeNull();
  });
});
