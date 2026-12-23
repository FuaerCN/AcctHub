import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  ipBlacklist,
  orders,
  paymentIntents,
  productCards,
  products,
  siteSettings,
  tenantDomains,
  userOauthIdentities,
  users,
} from '../../worker/db/schema/index';
import { resolveAgentTargetOrigin } from '../../worker/domains/auth/sso.service';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { signEpayParams } from '../../worker/domains/payment/payment.gateway';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 38：分站自定义域名过期防复活、FQDN 规范化、OAuth UnionID 跨生态隔离与直收 Webhook 主机边界（子域 #3）', () => {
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
        code: `w38_tier_${opts.slug}`,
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
        apiKey: `ak_w38_${opts.slug}`,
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

  it('1. 全局 SaaS 域名互斥防主站落入泛子域黑洞 + 过期主域自动降级递补 + 拒绝过去到期审批与 CF 同步复活', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'main.accthub.example' });
    const adminAuth = await ctx.adminHeaders();

    // 1.1 先配置免费二级域基座，再尝试将主站白名单设为其子域名 -> 400 拦截
    const setNeutral = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ neutral_base_domain: 'shops.accthub.example' }),
    });
    expect(setNeutral.status).toBe(200);

    const hijackMain = await ctx.jsonRequest<{ error?: string }>('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ main_hostnames: 'portal.shops.accthub.example' }),
    });
    expect(hijackMain.status).toBe(400);
    expect(hijackMain.data.error).toContain('子域名');

    // 1.2 绑定并激活两个分站独立域名（d1 主域，d2 备域）
    const { subToken, agent } = await seedActiveAgent(ctx, {
      email: 'w38-domain@example.com',
      slug: 'w38dom',
    });
    const agentHost = `http://${agent.slug}.localhost`;

    const bind1 = await ctx.jsonRequest<{ domain: { id: number } }>(`${agentHost}/api/agent/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${subToken}` },
      body: JSON.stringify({ hostname: 'd1.w38.example', is_primary: true }),
    });
    const bind2 = await ctx.jsonRequest<{ domain: { id: number } }>(`${agentHost}/api/agent/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${subToken}` },
      body: JSON.stringify({ hostname: 'd2.w38.example', is_primary: false }),
    });
    expect(bind1.status).toBe(200);
    expect(bind2.status).toBe(200);
    const d1Id = bind1.data.domain.id;
    const d2Id = bind2.data.domain.id;

    // 1.3 批准授权传入已过期时间 -> 400 拦截
    const pastExpiry = new Date(Date.now() - 300_000).toISOString().replace('T', ' ').slice(0, 19);
    const badApprove = await ctx.jsonRequest<{ error?: string }>(`/api/admin/domains/${d1Id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'approve', expires_at: pastExpiry }),
    });
    expect(badApprove.status).toBe(400);
    expect(badApprove.data.error).toContain('晚于当前时间');

    // 正常激活 d1 与 d2
    const futureExpiry = new Date(Date.now() + 86_400_000 * 30).toISOString().replace('T', ' ').slice(0, 19);
    expect(
      (
        await ctx.jsonRequest(`/api/admin/domains/${d1Id}/authorize`, {
          method: 'POST',
          headers: adminAuth,
          body: JSON.stringify({ action: 'approve', expires_at: futureExpiry }),
        })
      ).status
    ).toBe(200);
    expect(
      (
        await ctx.jsonRequest(`/api/admin/domains/${d2Id}/authorize`, {
          method: 'POST',
          headers: adminAuth,
          body: JSON.stringify({ action: 'approve', expires_at: futureExpiry }),
        })
      ).status
    ).toBe(200);

    // 1.4 管理员将主域 d1 的有效期改为过去时间 -> d1 自动取消主域并递补 d2 为主域
    const expireD1 = await ctx.jsonRequest(`/api/admin/domains/${d1Id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'set_expiry', expires_at: pastExpiry }),
    });
    expect(expireD1.status).toBe(200);

    const rowsAfterExpire = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.agentId, agent.id));
    const d1Row = rowsAfterExpire.find((r) => r.id === d1Id);
    const d2Row = rowsAfterExpire.find((r) => r.id === d2Id);
    expect(d1Row?.isPrimary).toBe(0);
    expect(d2Row?.isPrimary).toBe(1);

    // 1.5 配置 Cloudflare for SaaS 并 mock 返回 active，验证 verify 与 admin sync 均拒绝复活已过期域名
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'cf_saas_zone_id', value: 'zone_w38' },
        { key: 'cf_saas_api_token', value: 'tok_w38' },
      ])
      .onConflictDoNothing();

    const mockFetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          success: true,
          result: { id: 'cf_1', hostname: 'd1.w38.example', status: 'active', ssl: { status: 'active' } },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    vi.stubGlobal('fetch', mockFetch);

    const verifyExpired = await ctx.jsonRequest<{ error?: string }>(
      `${agentHost}/api/agent/domains/${d1Id}/verify`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${subToken}` },
      }
    );
    expect(verifyExpired.status).toBe(409);
    expect(verifyExpired.data.error).toContain('过期');

    const syncExpired = await ctx.jsonRequest<{ error?: string }>(`/api/admin/domains/${d1Id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'sync' }),
    });
    expect(syncExpired.status).toBe(409);
    expect(syncExpired.data.error).toContain('过期');
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('2. FQDN 尾部点号 Origin 在 OAuth 配置/授权/回调、CORS 与 SSO IPv6 回环下全链路规范化', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'main.accthub.example' });
    const adminAuth = await ctx.adminHeaders();
    const { subToken, agent } = await seedActiveAgent(ctx, {
      email: 'w38-fqdn@example.com',
      slug: 'w38fqdn',
    });
    const agentHost = `http://${agent.slug}.localhost`;

    const bindRes = await ctx.jsonRequest<{ domain: { id: number } }>(`${agentHost}/api/agent/domains`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${subToken}` },
      body: JSON.stringify({ hostname: 'shop-dot.w38.example.', is_primary: true }),
    });
    expect(bindRes.status).toBe(200);
    await ctx.jsonRequest(`/api/admin/domains/${bindRes.data.domain.id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'approve' }),
    });

    // 保存带尾部点号的 callback_base_url -> 规范化存储为无尾点 Origin
    const saveOauth = await ctx.jsonRequest<{ callback_base_url: string }>(
      `${agentHost}/api/agent/oauth/config`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${subToken}` },
        body: JSON.stringify({
          callback_base_url: 'https://shop-dot.w38.example.',
          providers: {
            google: { enabled: true, client_id: 'gid_w38', client_secret: 'gsec_w38' },
          },
        }),
      }
    );
    expect(saveOauth.status).toBe(200);
    expect(saveOauth.data.callback_base_url).toBe('https://shop-dot.w38.example');

    // 通过带尾点的自定义域名发起 OAuth -> redirect_uri 与回调跳转均无尾点
    const startRes = await ctx.jsonRequest<{ authorize_url: string }>(
      'https://shop-dot.w38.example./api/auth/oauth/start',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'google', mode: 'login', redirect_path: '/orders' }),
      }
    );
    expect(startRes.status).toBe(200);
    const authUrl = new URL(startRes.data.authorize_url);
    expect(authUrl.searchParams.get('redirect_uri')).toBe(
      'https://shop-dot.w38.example/api/auth/oauth/google/callback'
    );
    const state = authUrl.searchParams.get('state') || '';
    expect(state).toBeTruthy();

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const u = String(input);
        if (u.includes('oauth2.googleapis.com/token')) {
          return new Response(JSON.stringify({ access_token: 'gtok_w38' }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({
            sub: 'g_sub_w38_dot',
            email: 'dot-buyer@example.com',
            email_verified: true,
            name: 'Dot Buyer',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      })
    );

    const cbRes = await ctx.request(
      `https://shop-dot.w38.example/api/auth/oauth/google/callback?code=c_w38&state=${encodeURIComponent(state)}`
    );
    expect(cbRes.status).toBe(302);
    const location = cbRes.headers.get('Location') || '';
    expect(location.startsWith('https://shop-dot.w38.example/oauth/callback?ticket=')).toBe(true);

    // SSO IPv6 loopback [::1] 解析到 <slug>.localhost:<port>
    const ipv6Origin = await resolveAgentTargetOrigin(
      ctx.env,
      new Request('http://[::1]:8787/api/auth/sso/issue'),
      { id: agent.id, slug: agent.slug }
    );
    expect(ipv6Origin).toBe(`http://${agent.slug}.localhost:8787`);

    // 生产模式 CORS 同源 FQDN 尾点规范化比对
    const prodCtx = createTestApp({ APP_ENV: 'production', MAIN_HOSTNAMES: 'main.accthub.example' });
    try {
      const corsRes = await prodCtx.request('https://main.accthub.example./api/health', {
        headers: { Origin: 'https://main.accthub.example' },
      });
      expect(corsRes.status).toBe(200);
      expect(corsRes.headers.get('Access-Control-Allow-Origin')).toBe('https://main.accthub.example');
    } finally {
      prodCtx.close();
    }
  });

  it('3. OAuth UnionID 跨生态隔离（微信 vs QQ 不串号）+ OAuth/SSO 票据核销 IP 黑名单联防', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();

    // 主站启用 wechat_open、wechat_mp、qq 三个渠道
    const cfgRes = await ctx.jsonRequest('/api/admin/oauth/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        providers: {
          wechat_open: { enabled: true, client_id: 'wx_open_id', client_secret: 'wx_open_sec' },
          wechat_mp: { enabled: true, client_id: 'wx_mp_id', client_secret: 'wx_mp_sec' },
          qq: { enabled: true, client_id: 'qq_id', client_secret: 'qq_sec' },
        },
      }),
    });
    expect(cfgRes.status).toBe(200);

    // 注册会员 A 并直接绑定 wechat_open（unionId = shared_union_w38）
    const regA = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'wx-owner-w38@example.com', password: 'Password123!' }),
    });
    expect(regA.status).toBe(200);
    await ctx.db.insert(userOauthIdentities).values({
      siteAgentId: 0,
      userId: regA.data.user.id,
      provider: 'wechat_open',
      providerUserId: 'wx_openid_A',
      unionId: 'shared_union_w38',
      email: '',
      nickname: 'WeChat A',
      avatarUrl: '',
    });

    // 3.1 QQ 登录携带相同字符串 unionId = shared_union_w38 -> 不可串入 WeChat A 账号
    const startQq = await ctx.jsonRequest<{ authorize_url: string }>('/api/auth/oauth/start', {
      method: 'POST',
      body: JSON.stringify({ provider: 'qq', mode: 'login' }),
    });
    const qqState = new URL(startQq.data.authorize_url).searchParams.get('state') || '';

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: string | URL) => {
        const u = String(input);
        if (u.includes('graph.qq.com/oauth2.0/token')) {
          return new Response(JSON.stringify({ access_token: 'qq_tok' }), { status: 200 });
        }
        if (u.includes('graph.qq.com/oauth2.0/me')) {
          return new Response(JSON.stringify({ openid: 'qq_openid_B', unionid: 'shared_union_w38' }), {
            status: 200,
          });
        }
        if (u.includes('graph.qq.com/user/get_user_info')) {
          return new Response(JSON.stringify({ nickname: 'QQ User B' }), { status: 200 });
        }
        if (u.includes('api.weixin.qq.com/sns/oauth2/access_token')) {
          return new Response(
            JSON.stringify({ access_token: 'wx_tok', openid: 'wx_mp_openid_A', unionid: 'shared_union_w38' }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({ openid: 'wx_mp_openid_A', unionid: 'shared_union_w38', nickname: 'WX MP A' }),
          { status: 200 }
        );
      })
    );

    const qqCb = await ctx.request(
      `/api/auth/oauth/qq/callback?code=qq_code&state=${encodeURIComponent(qqState)}`
    );
    expect(qqCb.status).toBe(302);
    const qqTicket = new URL(qqCb.headers.get('Location') || '').searchParams.get('ticket') || '';
    expect(qqTicket).toBeTruthy();

    // 3.2 将 IP 198.51.100.77 拉入黑名单，核验 OAuth exchange 与 SSO issue/exchange 均拦截
    await ctx.db.insert(ipBlacklist).values({
      ipPattern: '198.51.100.77',
      reason: 'Wave 38 adversarial block',
    });

    const blockedExchange = await ctx.jsonRequest<{ error?: string }>('/api/auth/oauth/exchange', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ ticket: qqTicket }),
    });
    expect(blockedExchange.status).toBe(403);
    expect(blockedExchange.data.error).toContain('黑名单');

    // 正常 IP 核销 QQ 票据 -> 登录到独立新账号，未关联到 WeChat A
    const qqEx = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/oauth/exchange', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '198.51.100.88' },
      body: JSON.stringify({ ticket: qqTicket }),
    });
    expect(qqEx.status).toBe(200);
    expect(qqEx.data.user.id).not.toBe(regA.data.user.id);

    // 3.3 同生态 wechat_mp 使用相同 unionId -> 正确关联至 WeChat A
    const startMp = await ctx.jsonRequest<{ authorize_url: string }>('/api/auth/oauth/start', {
      method: 'POST',
      body: JSON.stringify({ provider: 'wechat_mp', mode: 'login' }),
    });
    const mpState = new URL(startMp.data.authorize_url).searchParams.get('state') || '';
    const mpCb = await ctx.request(
      `/api/auth/oauth/wechat_mp/callback?code=mp_code&state=${encodeURIComponent(mpState)}`
    );
    const mpTicket = new URL(mpCb.headers.get('Location') || '').searchParams.get('ticket') || '';
    const mpEx = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/oauth/exchange', {
      method: 'POST',
      body: JSON.stringify({ ticket: mpTicket }),
    });
    expect(mpEx.status).toBe(200);
    expect(mpEx.data.user.id).toBe(regA.data.user.id);

    // 3.4 黑名单 IP 拦截 SSO issue 与 exchange
    const { mainToken, agent } = await seedActiveAgent(ctx, {
      email: 'w38-sso@example.com',
      slug: 'w38sso',
    });
    const blockedSsoIssue = await ctx.jsonRequest<{ error?: string }>('/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mainToken}`, 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(blockedSsoIssue.status).toBe(403);

    const okSsoIssue = await ctx.jsonRequest<{ ticket: string }>('/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mainToken}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(okSsoIssue.status).toBe(200);

    const blockedSsoExchange = await ctx.jsonRequest<{ error?: string }>(
      `http://${agent.slug}.localhost/api/auth/sso/exchange`,
      {
        method: 'POST',
        headers: { 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({ ticket: okSsoIssue.data.ticket }),
      }
    );
    expect(blockedSsoExchange.status).toBe(403);
  });

  it('4. 分站直收支付 Webhook 严守租户宿主域名边界：跨分站与主站串扰回调均拦截，仅归属分站放行并全账守恒', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        saas_allow_own_payment_global: true,
        saas_allow_private_products_global: true,
      }),
    });

    const agentA = await seedActiveAgent(ctx, { email: 'w38-a@example.com', slug: 'w38a' });
    const agentB = await seedActiveAgent(ctx, { email: 'w38-b@example.com', slug: 'w38b' });
    const originA = `http://${agentA.agent.slug}.localhost`;
    const originB = `http://${agentB.agent.slug}.localhost`;

    // 分站 A 通过真实分站接口配置自有易支付直收通道并创建私有商品 + 卡密
    const setPayA = await ctx.jsonRequest(`${originA}/api/agent/payment-plugins/epay`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentA.subToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://epay-a.example.com',
          pid: '20001',
          key: 'secret_agent_a_key',
          pay_type: 'alipay',
        },
      }),
    });
    expect(setPayA.status).toBe(200);

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ name: 'W38 Group', slug: 'w38-group', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, name: 'W38 Cat', slug: 'w38-cat', sortOrder: 1 })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: agentA.agent.id,
        categoryId: cat.id,
        slug: 'w38-priv-prod',
        title: 'W38 Private Item',
        basePrice: 10,
        deliveryType: 'auto',
        stockMode: 'cards',
      })
      .returning();
    await ctx.db.insert(productCards).values({
      ownerAgentId: agentA.agent.id,
      productId: prod.id,
      cardContent: 'W38-CARD-0001',
      status: 'available',
    });

    // 买家在分站 A 注册登录并下单直收商品
    const buyerReg = await ctx.jsonRequest<{ token: string }>(`${originA}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ email: 'buyer-w38@example.com', password: 'Password123!' }),
    });
    expect(buyerReg.status).toBe(200);

    const createOrder = await ctx.jsonRequest<{
      order: { order_no: string };
      payment_intent: { intent_no: string; pay_amount: number };
    }>(`${originA}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${buyerReg.data.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        quantity: 1,
        contact_email: 'buyer-w38@example.com',
        query_password: 'QueryPassword123',
        payment_method: 'epay',
      }),
    });
    expect(createOrder.status).toBe(200);
    const intentNo = createOrder.data.payment_intent.intent_no;
    const orderNo = createOrder.data.order.order_no;

    const cbParams = {
      pid: '20001',
      trade_no: 'EPAY_W38_001',
      out_trade_no: intentNo,
      type: 'alipay',
      name: 'W38 Private Item',
      money: Number(createOrder.data.payment_intent.pay_amount).toFixed(2),
      trade_status: 'TRADE_SUCCESS',
    };
    const sign = signEpayParams(cbParams, 'secret_agent_a_key');
    const qs = new URLSearchParams({ ...cbParams, sign, sign_type: 'MD5' }).toString();

    // 4.1 跨分站发送到分站 B -> 400 tenant host mismatch
    const crossSubRes = await ctx.request(`${originB}/api/payments/webhook/epay?${qs}`);
    expect(crossSubRes.status).toBe(400);
    expect(await crossSubRes.text()).toContain('tenant host mismatch');

    // 4.2 跨租户发送到主站 -> 400 tenant host mismatch
    const crossMainRes = await ctx.request(`/api/payments/webhook/epay?${qs}`);
    expect(crossMainRes.status).toBe(400);
    expect(await crossMainRes.text()).toContain('tenant host mismatch');

    const [stillPending] = await ctx.db
      .select({ status: paymentIntents.status })
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, intentNo));
    expect(stillPending?.status).toBe('pending');

    // 4.3 发送到归属分站 A -> 200 success，订单履约完成且 7 项对账全绿
    const okRes = await ctx.request(`${originA}/api/payments/webhook/epay?${qs}`);
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('success');

    const [doneOrder] = await ctx.db
      .select({ status: orders.status })
      .from(orders)
      .where(and(eq(orders.orderNo, orderNo), eq(orders.agentId, agentA.agent.id)));
    expect(doneOrder?.status).toBe('delivered');

    const recon = await getFinanceReconciliation(ctx.env, '30');
    for (const check of recon.integrity_checks) {
      expect(check.passed, `${check.key}: ${check.detail}`).toBe(true);
      expect(check.count, `${check.key} count`).toBe(0);
    }
  });
});
