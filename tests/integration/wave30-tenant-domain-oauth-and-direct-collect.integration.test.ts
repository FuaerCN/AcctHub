import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orders,
  paymentIntents,
  paymentPlugins,
  productCards,
  products,
  siteSettings,
  tenantDomains,
  userOauthIdentities,
  users,
  walletEvents,
  walletTransactions,
} from '../../worker/db/schema/index';
import { walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { resolveAgentTargetOrigin } from '../../worker/domains/auth/sso.service';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { signEpayParams } from '../../worker/domains/payment/payment.gateway';
import { deductAgentDirectCollectFloorAtomic } from '../../worker/domains/payment/tenant-payment.service';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { hmacSha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 30：分站自定义域名 FQDN 并发配额与吊销递补、OAuth 跨域名回调隔离及直收补扣断点恢复（子域 #3）', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function assertAllSevenFinanceChecksPass(appCtx: TestAppContext) {
    const recon = await getFinanceReconciliation(appCtx.env, '30');
    for (const check of recon.integrity_checks) {
      expect(check.passed, `${check.key}: ${check.detail}`).toBe(true);
      expect(check.count, `${check.key} count`).toBe(0);
    }
  }

  async function seedActiveAgent(
    appCtx: TestAppContext,
    opts: {
      email: string;
      slug: string;
      maxCustomDomains?: number;
      discountRate?: number;
      parentAgentId?: number | null;
      allowOwnPayment?: number;
      allowPrivateProducts?: number;
    }
  ) {
    const [tier] = await appCtx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: `w30_tier_${opts.slug}`,
        name: `旗舰_${opts.slug}`,
        levelRank: 2,
        minRecharge: 0,
        discountRate: opts.discountRate ?? 0.7,
        allowCustomDomain: 1,
        maxCustomDomains: opts.maxCustomDomains ?? 2,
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
        parentAgentId: opts.parentAgentId ?? null,
        tierId: tier.id,
        slug: opts.slug,
        brandName: `Brand ${opts.slug}`,
        apiKey: `ak_w30_${opts.slug}`,
        status: 'active',
      })
      .returning();

    return { mainToken: reg.data.token, userId: reg.data.user.id, agent, tier };
  }

  async function exchangeAgentSubsiteToken(appCtx: TestAppContext, mainToken: string, slug: string) {
    const ssoRes = await appCtx.jsonRequest<{ ticket: string }>('/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${mainToken}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(ssoRes.status).toBe(200);
    const subSession = await appCtx.jsonRequest<{ token: string }>(
      `http://${slug}.localhost/api/auth/sso/exchange`,
      {
        method: 'POST',
        body: JSON.stringify({ ticket: ssoRes.data.ticket }),
      }
    );
    expect(subSession.status).toBe(200);
    return subSession.data.token;
  }

  it('1. 全局 SaaS 域名 FQDN/端口剥离与互斥防黑洞 + 并发独立域名绑定单语句配额 CAS 锁 + 主域吊销自动递补', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'main.accthub.example' });
    const adminAuth = await ctx.adminHeaders();

    // 1.1 总控配置 neutral_base_domain 与 saas_cname_target：自动剥离 FQDN 尾部点号、端口、凭据和查询串
    const cleanPolicyRes = await ctx.jsonRequest<{
      neutral_base_domain: string;
      saas_cname_target: string;
    }>('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        neutral_base_domain: 'https://ops@Stores.AcctHub.Example.:8443/path?foo=1',
        saas_cname_target: 'https://Ingress.Edge-Cname.Example.:443/#hash',
      }),
    });
    expect(cleanPolicyRes.status).toBe(200);
    expect(cleanPolicyRes.data.neutral_base_domain).toBe('stores.accthub.example');
    expect(cleanPolicyRes.data.saas_cname_target).toBe('ingress.edge-cname.example');

    // 1.2 拒绝 neutral_base_domain 与 saas_cname_target 重叠或非法保留后缀 (*.workers.dev)
    const collideRes = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        neutral_base_domain: 'sub.ingress.edge-cname.example',
      }),
    });
    expect(collideRes.status).toBe(400);

    const reservedRes = await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        saas_cname_target: 'bad-target.workers.dev',
      }),
    });
    expect(reservedRes.status).toBe(400);

    // 1.3 开启 Cloudflare for SaaS 模式，验证 max_custom_domains = 1 下 4 路并发绑定仅 1 路落库，其余 3 路自动清理孤儿 CF Hostname
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        cf_saas_zone_id: 'zone_w30_test',
        cf_saas_api_token: 'cf_tok_w30_secret',
      }),
    });

    const racer = await seedActiveAgent(ctx, {
      email: 'w30-racer@example.test',
      slug: 'w30racer',
      maxCustomDomains: 1,
    });
    const racerSubToken = await exchangeAgentSubsiteToken(ctx, racer.mainToken, 'w30racer');

    const deletedCfIds: string[] = [];
    let cfCounter = 0;
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('api.cloudflare.com/client/v4/zones/zone_w30_test/custom_hostnames')) {
          if (init?.method === 'DELETE') {
            deletedCfIds.push(url.split('/').pop() || '');
            return new Response(JSON.stringify({ success: true }), { status: 200 });
          }
          cfCounter += 1;
          const cfId = `cf_host_${cfCounter}`;
          await new Promise((r) => setTimeout(r, 15));
          return new Response(
            JSON.stringify({
              success: true,
              result: { id: cfId, status: 'active', ssl: { status: 'active' } },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return realFetch(input, init);
      })
    );

    const appCtx = ctx;
    const bindResults = await Promise.all(
      ['one', 'two', 'three', 'four'].map((tag) =>
        appCtx.jsonRequest(`http://w30racer.localhost/api/agent/domains`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${racerSubToken}` },
          body: JSON.stringify({ hostname: `race-${tag}.brand.example` }),
        })
      )
    );
    expect(bindResults.filter((r) => r.status === 200)).toHaveLength(1);
    expect(bindResults.filter((r) => r.status === 403)).toHaveLength(3);

    const storedRacerDomains = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.agentId, racer.agent.id));
    expect(storedRacerDomains).toHaveLength(1);
    expect(deletedCfIds).toHaveLength(3);

    // 1.4 双域名分站：主域名被总控吊销时立即清除 isPrimary=0，并自动递补另一已激活未过期域名为新主域
    const multi = await seedActiveAgent(ctx, {
      email: 'w30-multi@example.test',
      slug: 'w30multi',
      maxCustomDomains: 3,
    });
    const multiSubToken = await exchangeAgentSubsiteToken(ctx, multi.mainToken, 'w30multi');

    const b1 = await ctx.jsonRequest<{ domain: { id: number } }>(
      'http://w30multi.localhost/api/agent/domains',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${multiSubToken}` },
        body: JSON.stringify({ hostname: 'primary-a.multi.example', is_primary: true }),
      }
    );
    const b2 = await ctx.jsonRequest<{ domain: { id: number } }>(
      'http://w30multi.localhost/api/agent/domains',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${multiSubToken}` },
        body: JSON.stringify({ hostname: 'backup-b.multi.example', is_primary: false }),
      }
    );
    expect(b1.status).toBe(200);
    expect(b2.status).toBe(200);

    const revokePrimary = await ctx.jsonRequest(`/api/admin/domains/${b1.data.domain.id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'revoke', note: '主域违规吊销测试' }),
    });
    expect(revokePrimary.status).toBe(200);

    const afterRevokeRows = await ctx.db
      .select()
      .from(tenantDomains)
      .where(eq(tenantDomains.agentId, multi.agent.id));
    const rowA = afterRevokeRows.find((r) => r.id === b1.data.domain.id);
    const rowB = afterRevokeRows.find((r) => r.id === b2.data.domain.id);
    expect(rowA?.status).toBe('revoked');
    expect(rowA?.isPrimary).toBe(0);
    expect(rowB?.status).toBe('active');
    expect(rowB?.isPrimary).toBe(1);

    const targetOrigin = await resolveAgentTargetOrigin(
      ctx.env,
      new Request('https://main.accthub.example/api/auth/sso/issue'),
      { id: multi.agent.id, slug: multi.agent.slug }
    );
    expect(targetOrigin).toBe('https://backup-b.multi.example');
  });

  it('2. OAuth 跨域名误打回调不烧毁在途 State、取消授权原子销毁 State 并安全回跳发起域、同平台防静默夺号', async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'main.accthub.example' });
    const adminAuth = await ctx.adminHeaders();

    await ctx.db.insert(siteSettings).values({
      key: 'neutral_base_domain',
      value: 'stores.accthub.example',
    });

    const subA = await seedActiveAgent(ctx, {
      email: 'w30-oa-a@example.test',
      slug: 'w30oaa',
      maxCustomDomains: 2,
    });
    const subB = await seedActiveAgent(ctx, {
      email: 'w30-oa-b@example.test',
      slug: 'w30oab',
      maxCustomDomains: 2,
    });

    await ctx.db.insert(tenantDomains).values({
      agentId: subA.agent.id,
      hostname: 'auth.sub-a.example',
      domainType: 'custom',
      isPrimary: 1,
      authMode: 'manual_approval',
      status: 'active',
      sslStatus: 'active',
    });

    const subAToken = await exchangeAgentSubsiteToken(ctx, subA.mainToken, 'w30oaa');
    const cfgRes = await ctx.jsonRequest('https://auth.sub-a.example/api/agent/oauth/config', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${subAToken}` },
      body: JSON.stringify({
        callback_base_url: 'https://auth.sub-a.example',
        providers: {
          github: { enabled: true, client_id: 'GH_W30_A', client_secret: 'GH_W30_A_SEC' },
        },
      }),
    });
    expect(cfgRes.status).toBe(200);
    expect(adminAuth.Authorization).toBeTruthy();

    // 买家从分站 A 的二级域名发起登录（returnOrigin = https://w30oaa.stores.accthub.example，callbackOrigin = https://auth.sub-a.example）
    const startLogin = await ctx.jsonRequest<{ authorize_url: string }>(
      'https://w30oaa.stores.accthub.example/api/auth/oauth/start',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'github', mode: 'login', redirect_path: '/orders' }),
      }
    );
    expect(startLogin.status).toBe(200);
    const victimState = new URL(startLogin.data.authorize_url).searchParams.get('state') || '';
    expect(victimState).toMatch(/^oas_/);

    // 2A) 攻击者将 victimState 打向同租户未配置为回调域的二级域名：必须 403 硬拦截且不会提前烧毁 victimState！
    const wrongDomainHit = await ctx.request(
      `https://w30oaa.stores.accthub.example/api/auth/oauth/github/callback?code=FAKE_CODE&state=${encodeURIComponent(victimState)}`
    );
    expect(wrongDomainHit.status).toBe(403);

    // 随后真实浏览器命中正确回调域 https://auth.sub-a.example：victimState 仍有效并安全回跳至发起域 https://w30oaa.stores.accthub.example
    let mockGhUid = 10001;
    let mockGhEmail = 'alice@sub-a.test';
    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('github.com/login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'gho_w30_valid' }), { status: 200 });
        }
        if (url.includes('api.github.com/user/emails')) {
          return new Response(JSON.stringify([{ email: mockGhEmail, primary: true, verified: true }]), {
            status: 200,
          });
        }
        if (url.includes('api.github.com/user')) {
          return new Response(
            JSON.stringify({ id: mockGhUid, login: `gh_${mockGhUid}`, name: 'Alice SubA' }),
            { status: 200 }
          );
        }
        return realFetch(input, init);
      })
    );

    const validCb = await ctx.request(
      `https://auth.sub-a.example/api/auth/oauth/github/callback?code=REAL_CODE&state=${encodeURIComponent(victimState)}`
    );
    expect(validCb.status).toBe(302);
    const loc = new URL(validCb.headers.get('location') || '');
    expect(loc.origin).toBe('https://w30oaa.stores.accthub.example');
    const ticket = loc.searchParams.get('ticket') || '';
    expect(ticket).toMatch(/^aho_/);

    const exAlice = await ctx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      'https://w30oaa.stores.accthub.example/api/auth/oauth/exchange',
      { method: 'POST', body: JSON.stringify({ ticket }) }
    );
    expect(exAlice.status).toBe(200);
    expect(exAlice.data.user.email).toBe('alice@sub-a.test');

    // 2B) 用户取消授权回调 (?error=access_denied&state=...)：原子销毁 State、回跳至 returnOrigin，且跨租户注入 State 返回 401
    const startCancel = await ctx.jsonRequest<{ authorize_url: string }>(
      'https://w30oaa.stores.accthub.example/api/auth/oauth/start',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'github', mode: 'login' }),
      }
    );
    const cancelState = new URL(startCancel.data.authorize_url).searchParams.get('state') || '';

    // 跨租户把分站 A 的 cancelState 注入到分站 B 的取消回调 -> 401 拒绝
    const crossTenantCancel = await ctx.request(
      `https://w30oab.stores.accthub.example/api/auth/oauth/github/callback?error=access_denied&state=${encodeURIComponent(cancelState)}`
    );
    expect(crossTenantCancel.status).toBe(401);
    expect(subB.agent.slug).toBe('w30oab');

    // 合法命中分站 A 回调域取消：回跳至发起域 w30oaa.stores.accthub.example 且 State 被永久销毁
    const okCancel = await ctx.request(
      `https://auth.sub-a.example/api/auth/oauth/github/callback?error=access_denied&state=${encodeURIComponent(cancelState)}`
    );
    expect(okCancel.status).toBe(302);
    const cancelLoc = new URL(okCancel.headers.get('location') || '');
    expect(cancelLoc.origin).toBe('https://w30oaa.stores.accthub.example');
    expect(cancelLoc.searchParams.get('error')).toBe('已取消第三方登录授权');

    const replayCancelledState = await ctx.request(
      `https://auth.sub-a.example/api/auth/oauth/github/callback?code=LATE_CODE&state=${encodeURIComponent(cancelState)}`
    );
    expect(replayCancelledState.status).toBe(401);

    // 2C) 同平台异号防静默夺号：Alice 已绑定 GitHub UID 10001，另一个 GitHub UID 99999 即便携带同验证邮箱也严禁静默挂接到 Alice 账号
    mockGhUid = 99999;
    mockGhEmail = 'alice@sub-a.test';
    const startHijack = await ctx.jsonRequest<{ authorize_url: string }>(
      'https://w30oaa.stores.accthub.example/api/auth/oauth/start',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'github', mode: 'login' }),
      }
    );
    const hijackState = new URL(startHijack.data.authorize_url).searchParams.get('state') || '';
    const hijackCb = await ctx.request(
      `https://auth.sub-a.example/api/auth/oauth/github/callback?code=HIJACK_CODE&state=${encodeURIComponent(hijackState)}`
    );
    expect(hijackCb.status).toBe(302);
    const hijackLoc = new URL(hijackCb.headers.get('location') || '');
    expect(hijackLoc.searchParams.get('ticket')).toBeNull();
    expect(hijackLoc.searchParams.get('error')).toContain('已绑定其他同平台第三方身份');

    const aliceIdentities = await ctx.db
      .select()
      .from(userOauthIdentities)
      .where(
        and(
          eq(userOauthIdentities.siteAgentId, subA.agent.id),
          eq(userOauthIdentities.userId, exAlice.data.user.id)
        )
      );
    expect(aliceIdentities).toHaveLength(1);
    expect(aliceIdentities[0]?.providerUserId).toBe('10001');
  });

  it('3. 支付回调防无单密钥探测/跨通道混淆与分站直收 retry-funding 私有单拦截及崩溃滞留 processing 幂等自愈', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();

    await ctx.db
      .insert(paymentPlugins)
      .values([
        {
          id: 'epay',
          name: 'Epay',
          description: 'Main Epay',
          enabled: 1,
          configJson: JSON.stringify({ pid: '10001', key: 'main_epay_key_w30', api_url: 'https://pay.test' }),
        },
        {
          id: 'stripe',
          name: 'Stripe',
          description: 'Main Stripe',
          enabled: 1,
          configJson: JSON.stringify({ webhook_secret: 'whsec_main_w30' }),
        },
      ])
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: { enabled: 1 },
      });

    // 3A) 不存在的支付单、跨通道回调（拿 epay 回调打 stripe 支付单）以及直收归属错配单均前置拦截
    const ghostParams: Record<string, string> = {
      pid: '10001',
      out_trade_no: 'PAY-GHOST-NOT-FOUND',
      trade_no: 'T1',
      money: '50.00',
      trade_status: 'TRADE_SUCCESS',
    };
    ghostParams.sign = signEpayParams(ghostParams, 'main_epay_key_w30');
    const ghostEpay = await ctx.request(`/api/payments/webhook/epay?${new URLSearchParams(ghostParams)}`);
    expect(ghostEpay.status).toBe(400);

    const ghostStripeBody = JSON.stringify({
      type: 'checkout.session.completed',
      data: {
        object: { client_reference_id: 'PAY-GHOST-STRIPE', metadata: { intent_no: 'PAY-GHOST-STRIPE' } },
      },
    });
    const ts = Math.floor(Date.now() / 1000);
    const sig = await hmacSha256Hex('whsec_main_w30', `${ts}.${ghostStripeBody}`);
    const ghostStripe = await ctx.request('/api/payments/webhook/stripe', {
      method: 'POST',
      headers: { 'Stripe-Signature': `t=${ts},v1=${sig}` },
      body: ghostStripeBody,
    });
    expect(ghostStripe.status).toBe(401);

    // 写入一笔 Stripe 支付单，尝试通过易支付回调跨通道核销 -> 400 拦截
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-W30-STRIPE-ONLY',
      bizType: 'order',
      bizRef: 'ORD-W30-S1',
      provider: 'stripe',
      currency: 'USD',
      amountCny: 100,
      payAmount: 14,
      status: 'pending',
      expiresAt: '2030-01-01 00:00:00',
    });
    const crossProvParams: Record<string, string> = {
      pid: '10001',
      out_trade_no: 'PAY-W30-STRIPE-ONLY',
      trade_no: 'T2',
      money: '100.00',
      trade_status: 'TRADE_SUCCESS',
    };
    crossProvParams.sign = signEpayParams(crossProvParams, 'main_epay_key_w30');
    const crossProvRes = await ctx.request(
      `/api/payments/webhook/epay?${new URLSearchParams(crossProvParams)}`
    );
    expect(crossProvRes.status).toBe(400);

    // 3B) 分站直收 retry-funding：拦截非平台代销私有商品单，并支持崩溃滞留 processing 的已扣底价+已认领卡密单零双扣恢复
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_own_payment_global: true, saas_allow_private_products_global: true }),
    });

    const parent = await seedActiveAgent(ctx, {
      email: 'w30-p@example.test',
      slug: 'w30parent',
      discountRate: 0.6,
    });
    const seller = await seedActiveAgent(ctx, {
      email: 'w30-s@example.test',
      slug: 'w30seller',
      discountRate: 0.7,
      parentAgentId: parent.agent.id,
    });
    // 注册默认体验金 ¥50，为 seller 补记充值 +¥100 使其余额为 ¥150（双式记账守恒）
    await ctx.db.update(users).set({ balance: 150 }).where(eq(users.id, seller.userId));
    await ctx.db.insert(walletTransactions).values({
      userId: seller.userId,
      type: 'recharge',
      amount: 100,
      balanceAfter: 150,
      refNo: 'TOPUP-W30-SELLER',
      note: '站长预存拿货底价',
    });

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w30-grp', name: 'Wave30 专区', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w30-cat', name: 'Wave30 分类', sortOrder: 1 })
      .returning();
    const [platProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w30-plat-prod',
        title: 'Wave30 平台代销旗舰卡',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    const [privProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: seller.agent.id,
        productSource: 'tenant_private',
        categoryId: cat.id,
        slug: 'w30-priv-prod',
        title: 'Wave30 分站私有卡',
        basePrice: 80,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 80 }]),
        isActive: 1,
      })
      .returning();

    const sellerSubToken = await exchangeAgentSubsiteToken(ctx, seller.mainToken, 'w30seller');

    // 私有商品若异常处于 awaiting_agent_funding，调用 retry-funding 必须 403 硬拦截，不会扣站长平台余额
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W30-PRIV-FORBID',
      agentId: seller.agent.id,
      tenantSlug: seller.agent.slug,
      contactEmail: 'priv-buyer@example.test',
      productId: privProd.id,
      productOwnerAgentId: seller.agent.id,
      settlementMode: 'tenant_direct_collect',
      productTitle: privProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 80,
      totalAmount: 80,
      paymentMethod: 'epay',
      status: 'awaiting_agent_funding',
    });
    const forbidPrivRetry = await ctx.jsonRequest(
      'http://w30seller.localhost/api/agent/orders/ORD-W30-PRIV-FORBID/retry-funding',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerSubToken}` },
      }
    );
    expect(forbidPrivRetry.status).toBe(403);

    // 模拟平台代销直收订单在上次 retry-funding 中已扣底价 ¥70（150 -> 80）且已认领第 1 张卡密后进程崩溃滞留 processing
    const stuckOrderNo = 'ORD-W30-DC-STUCK';
    const stuckIntentNo = 'PAY-W30-DC-STUCK';
    await ctx.db.insert(paymentIntents).values({
      intentNo: stuckIntentNo,
      bizType: 'order',
      bizRef: stuckOrderNo,
      siteAgentId: seller.agent.id,
      paymentOwnerAgentId: seller.agent.id,
      settlementMode: 'tenant_direct_collect',
      provider: 'epay',
      currency: 'CNY',
      amountCny: 120,
      payAmount: 120,
      providerTradeNo: 'EP-STUCK-001',
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({ fulfillment: { mainUnitPrice: 100 } }),
      expiresAt: '2030-01-01 00:00:00',
    });
    await ctx.db.insert(orders).values({
      orderNo: stuckOrderNo,
      publicOrderNo: 'AHQ-W30-DC-STUCK',
      agentId: seller.agent.id,
      tenantSlug: seller.agent.slug,
      contactEmail: 'stuck-buyer@example.test',
      productId: platProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: platProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'epay',
      paymentIntentNo: stuckIntentNo,
      status: 'processing',
    });
    const preDeduct = await deductAgentDirectCollectFloorAtomic(ctx.env, ctx.db, {
      orderNo: stuckOrderNo,
      sellingAgentId: seller.agent.id,
      baseMainTotal: 100,
      totalAmount: 120,
    });
    expect(preDeduct.funded).toBe(true);
    expect(preDeduct.floorAmount).toBe(70);

    await ctx.db.insert(productCards).values([
      {
        ownerAgentId: 0,
        productId: platProd.id,
        specId: 'std',
        cardContent: 'W30-DC-CLAIMED-CARD-01',
        status: 'sold',
        orderNo: stuckOrderNo,
      },
      {
        ownerAgentId: 0,
        productId: platProd.id,
        specId: 'std',
        cardContent: 'W30-DC-SPARE-CARD-02',
        status: 'available',
      },
    ]);

    // 站长再次点击 retry-funding：必须幂等接管滞留 processing 单，不二次扣 ¥70、不二次扣第 2 张卡密，精准结算上级极差 ¥10 并交付第 1 张卡密！
    const resumeRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `http://w30seller.localhost/api/agent/orders/${stuckOrderNo}/retry-funding`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerSubToken}` },
      }
    );
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.data).toEqual({ ok: true, status: 'delivered' });

    const [sellerAfter, parentAfter, stuckAfter, cardsAfter, floorEvents] = await Promise.all([
      ctx.db.select().from(users).where(eq(users.id, seller.userId)).get(),
      ctx.db.select().from(users).where(eq(users.id, parent.userId)).get(),
      ctx.db.select().from(orders).where(eq(orders.orderNo, stuckOrderNo)).get(),
      ctx.db.select().from(productCards).where(eq(productCards.productId, platProd.id)).all(),
      ctx.db
        .select()
        .from(walletEvents)
        .where(eq(walletEvents.eventKey, walletEventKey('direct-collect-floor', stuckOrderNo)))
        .all(),
    ]);

    expect(sellerAfter?.balance).toBe(80); // 150 - 70 = 80（未发生二次扣款）
    expect(parentAfter?.balance).toBe(60); // 50 + 10 = 60（精准派发 1 次上级极差）
    expect(floorEvents).toHaveLength(1);
    expect(stuckAfter?.status).toBe('delivered');
    expect(stuckAfter?.commissionAmount).toBe(10);
    expect(cardsAfter.filter((c) => c.status === 'sold')).toHaveLength(1);
    expect(cardsAfter.filter((c) => c.status === 'available')).toHaveLength(1);
    expect(await readDeliveryPayload(ctx.env, stuckOrderNo, stuckAfter?.deliveredPayload || '')).toBe(
      'W30-DC-CLAIMED-CARD-01'
    );

    await assertAllSevenFinanceChecksPass(ctx);
  });
});
