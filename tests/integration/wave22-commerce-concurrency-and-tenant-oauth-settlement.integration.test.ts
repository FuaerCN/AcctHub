import { and, eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  adminAuditLogs,
  agents,
  agentTiers,
  categories,
  categoryGroups,
  coupons,
  groupBuyMembers,
  groupBuySessions,
  orders,
  productCards,
  products,
  promoTransactions,
  siteSettings,
  tenantDomains,
  users,
  walletEvents,
  walletTransactions,
} from '../../worker/db/schema/index';
import { walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { resolveAgentTargetOrigin } from '../../worker/domains/auth/sso.service';
import {
  fulfillCompletedGroupBuySession,
  runScheduledGroupBuyMaintenance,
} from '../../worker/domains/commerce/group-buy.fulfill.service';
import { commitPaidGroupBuyOrder } from '../../worker/domains/commerce/group-buy.service';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import {
  balanceOrderRiskGroupBuyKey,
  claimDirectOrderCoupon,
  directOrderCouponKey,
  rollbackDirectOrderCoupon,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { balanceOrderCouponKey } from '../../worker/domains/orders/orders.wallet.repo';
import { createPaymentIntent } from '../../worker/domains/payment/payment.service';
import { refundDirectCollectFloorAtomicRepo } from '../../worker/domains/payment/payment-posting.repo';
import { deductAgentDirectCollectFloorAtomic } from '../../worker/domains/payment/tenant-payment.service';
import {
  isDomainExpiryPassed,
  isValidCustomDomain,
  normalizeHostname,
} from '../../worker/infra/cloudflare-saas';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 22：拼团并发成团锁/秒杀优惠券回补（子域 #2）与分站 FQDN/OAuth 动态隔离/直收重扣边界（子域 #3）', () => {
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

  async function seedCatalogProduct(
    appCtx: TestAppContext,
    overrides?: Partial<typeof products.$inferInsert>
  ) {
    const [grp] = await appCtx.db
      .insert(categoryGroups)
      .values({ slug: `w22-grp-${Date.now()}`, name: 'Wave22 专区', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: `w22-cat-${Date.now()}`, name: 'Wave22 分类', sortOrder: 1 })
      .returning();
    const [prod] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: `w22-prod-${Date.now()}`,
        title: 'Wave22 旗舰会员',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
        ...overrides,
      })
      .returning();
    return prod;
  }

  it('1. [子域 #2] 拼团满员 6 路并发成团零重复扣卡 + 滞留 processing 已占卡断点无损恢复 + 风控待审拼团冲突退券审计闭环', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();
    const prod = await seedCatalogProduct(ctx, {
      groupBuyEnabled: 1,
      groupBuySize: 2,
      groupBuyPrice: 60,
      groupBuyHours: 24,
    });

    // 准备 3 张可用本地卡密（2 人团成团须严格只消耗 2 张，剩余 1 张 available）
    const insertedCards = await ctx.db
      .insert(productCards)
      .values([
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: 'W22-GB-CARD-1',
          status: 'available',
        },
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: 'W22-GB-CARD-2',
          status: 'available',
        },
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: 'W22-GB-CARD-3',
          status: 'available',
        },
      ])
      .returning();

    const reg1 = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w22-gb1@example.test', password: 'Password123!' }),
    });
    const reg2 = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w22-gb2@example.test', password: 'Password123!' }),
    });
    const u1 = reg1.data.user.id;
    const u2 = reg2.data.user.id;

    // 构造已满员 2/2 的 completed 拼团场次：
    // - 团员 1 模拟前一次成团发卡中途崩溃（已处于 processing 且已认领 CARD-1，尚未落盘 deliveredPayload）
    // - 团员 2 处于 grouping 待发卡态
    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW22RACE',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: u1,
        leaderName: 'Leader1',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 60,
        status: 'completed',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
        completedAt: new Date().toISOString(),
      })
      .returning();

    await ctx.db.insert(orders).values([
      {
        orderNo: 'AH-W22-GB-M1',
        publicOrderNo: 'AHQ-W22-GB-M1',
        userId: u1,
        contactEmail: 'w22-gb1@example.test',
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 60,
        totalAmount: 60,
        paymentMethod: 'balance',
        status: 'processing',
        groupBuySessionId: session.id,
      },
      {
        orderNo: 'AH-W22-GB-M2',
        publicOrderNo: 'AHQ-W22-GB-M2',
        userId: u2,
        contactEmail: 'w22-gb2@example.test',
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 60,
        totalAmount: 60,
        paymentMethod: 'balance',
        status: 'grouping',
        groupBuySessionId: session.id,
      },
    ]);
    await ctx.db
      .update(productCards)
      .set({ status: 'sold', orderNo: 'AH-W22-GB-M1', soldAt: new Date().toISOString() })
      .where(eq(productCards.id, insertedCards[0].id));

    await ctx.db.insert(groupBuyMembers).values([
      {
        sessionId: session.id,
        userId: u1,
        orderNo: 'AH-W22-GB-M1',
        email: 'w22-gb1@example.test',
        paidAmount: 60,
        status: 'paid',
      },
      {
        sessionId: session.id,
        userId: u2,
        orderNo: 'AH-W22-GB-M2',
        email: 'w22-gb2@example.test',
        paidAmount: 60,
        status: 'paid',
      },
    ]);

    // 6 路并发触发成团履约与定时补偿巡检
    await Promise.all([
      fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://accthub.test'),
      fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://accthub.test'),
      commitPaidGroupBuyOrder(ctx.env, ctx.db, {
        siteAgentId: 0,
        product: prod,
        specId: 'std',
        orderNo: 'AH-W22-GB-M2',
        user: { id: u2, displayName: 'U2', email: 'w22-gb2@example.test' },
        contactEmail: 'w22-gb2@example.test',
        paidAmount: 60,
        promoUsedAmount: 0,
        mode: 'join',
        groupBuyCode: 'GBW22RACE',
        originUrl: 'https://accthub.test',
      }),
      runScheduledGroupBuyMaintenance(ctx.env),
      runScheduledGroupBuyMaintenance(ctx.env),
      fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://accthub.test'),
    ]);

    const allCards = await ctx.db.select().from(productCards).where(eq(productCards.productId, prod.id));
    expect(allCards.filter((c) => c.status === 'sold')).toHaveLength(2);
    expect(allCards.filter((c) => c.status === 'available')).toHaveLength(1);

    const [m1Ord] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W22-GB-M1'));
    const [m2Ord] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W22-GB-M2'));
    expect(m1Ord.status).toBe('delivered');
    expect(m2Ord.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, m1Ord.orderNo, m1Ord.deliveredPayload)).toBe('W22-GB-CARD-1');
    const m2Card = await readDeliveryPayload(ctx.env, m2Ord.orderNo, m2Ord.deliveredPayload);
    expect(['W22-GB-CARD-2', 'W22-GB-CARD-3']).toContain(m2Card);

    // 风控待审拼团单（携带限量优惠券 maxUses=1 + 推广金 ¥10 + 现金 ¥40）放行时目标团已超时 -> 200 原子退余额/推广金/券 + 写审计日志
    const [cpn] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W22GBONLY1',
        name: 'Wave22 拼团限量券',
        discountType: 'fixed',
        discountValue: 10,
        minOrderAmount: 50,
        maxUses: 1,
        usedCount: 1,
        isActive: 1,
      })
      .returning();

    const [expiredSess] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW22EXP',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: u1,
        leaderName: 'Leader1',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 60,
        status: 'expired_refunded',
        expiresAt: new Date(Date.now() - 3600_000).toISOString(),
      })
      .returning();

    // u2 注册自带 ¥50 体验金流水；为其记入 -¥40 下单扣款流水与 +¥10/-¥10 推广金流水以保持双式记账守恒
    await ctx.db.update(users).set({ balance: 10, promoBalance: 0 }).where(eq(users.id, u2));
    await ctx.db.insert(walletTransactions).values({
      userId: u2,
      type: 'order_pay',
      amount: -40,
      balanceAfter: 10,
      refNo: 'AH-W22-RISK-GB',
      note: '拼团待审订单扣款',
    });
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W22-RISK-GB',
      publicOrderNo: 'AHQ-W22-RISK-GB',
      userId: u2,
      contactEmail: 'w22-gb2@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 40,
      couponCode: 'W22GBONLY1',
      couponDiscount: 10,
      promoUsedAmount: 10,
      paymentMethod: 'balance',
      status: 'risk_review',
    });
    await ctx.db.insert(promoTransactions).values([
      {
        userId: u2,
        type: 'reward',
        amount: 10,
        balanceAfter: 10,
        refNo: 'PROMO-SEED-W22',
        note: '推广奖励入账',
      },
      {
        userId: u2,
        type: 'spend',
        amount: -10,
        balanceAfter: 0,
        refNo: 'AH-W22-RISK-GB',
        note: '拼团抵扣推广金',
      },
    ]);
    await ctx.db.insert(walletEvents).values([
      {
        eventKey: balanceOrderCouponKey('AH-W22-RISK-GB'),
        attemptId: crypto.randomUUID(),
        amount: cpn.id,
      },
      {
        eventKey: balanceOrderRiskGroupBuyKey('AH-W22-RISK-GB'),
        attemptId: crypto.randomUUID(),
        amount: expiredSess.id,
      },
    ]);

    const approveRes = await ctx.jsonRequest<{
      ok: boolean;
      status: string;
      refunded_on_conflict?: boolean;
    }>('/api/admin/orders/AH-W22-RISK-GB/approve-risk', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ note: '核验放行' }),
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.data.ok).toBe(true);
    expect(approveRes.data.status).toBe('refunded');
    expect(approveRes.data.refunded_on_conflict).toBe(true);

    const [u2After] = await ctx.db.select().from(users).where(eq(users.id, u2));
    expect(u2After.balance).toBe(50);
    expect(u2After.promoBalance).toBe(10);
    const [cpnAfter] = await ctx.db.select().from(coupons).where(eq(coupons.id, cpn.id));
    expect(cpnAfter.usedCount).toBe(0);

    const riskAudits = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'order.approve_risk'));
    expect(riskAudits.length).toBeGreaterThanOrEqual(1);

    // 非余额即时单核销券在券被物理删除后执行 rollbackDirectOrderCoupon 仍清除孤儿 wallet_events
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W22-DIR-CPN',
      publicOrderNo: 'AHQ-W22-DIR-CPN',
      contactEmail: 'dir@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 90,
      paymentMethod: 'demo_instant',
      status: 'processing',
    });
    expect(await claimDirectOrderCoupon(ctx.db, 'AH-W22-DIR-CPN', cpn.id)).toBe(true);
    await ctx.db.delete(coupons).where(eq(coupons.id, cpn.id));
    await rollbackDirectOrderCoupon(ctx.db, 'AH-W22-DIR-CPN');
    const orphanCpnEvt = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, directOrderCouponKey('AH-W22-DIR-CPN')));
    expect(orphanCpnEvt).toHaveLength(0);

    await assertAllSevenFinanceChecksPass(ctx);
  });

  it('2. [子域 #3] FQDN 共享平台域禁绑与 ISO 到期排序修复 + OAuth 域名吊销/过户动态拦截与并发首次注册零幻影双号', async () => {
    ctx = createTestApp({
      MAIN_HOSTNAMES: 'main.accthub.example',
    });
    const adminAuth = await ctx.adminHeaders();

    // FQDN 归一化与保留/共享平台域名禁绑
    expect(normalizeHostname('https://user:pwd@Shop.Brand.Example.:8443/checkout?x=1#top')).toBe(
      'shop.brand.example'
    );
    expect(isValidCustomDomain('evil.workers.dev')).toBe(false);
    expect(isValidCustomDomain('landing.pages.dev')).toBe(false);
    expect(isValidCustomDomain('1.168.192.in-addr.arpa')).toBe(false);
    expect(isValidCustomDomain('hidden.onion')).toBe(false);
    expect(isValidCustomDomain('shop.xn--fiqs8s')).toBe(true);
    expect(isValidCustomDomain('a.b.example.com')).toBe(true);

    // CNAME 接入域的子域名同样触发 404 反溯源
    await ctx.db.insert(siteSettings).values([
      { key: 'saas_cname_target', value: 'cname.edge-router.test' },
      { key: 'neutral_base_domain', value: 'stores.accthub.example' },
    ]);
    const cnameSubProbe = await ctx.request('https://probe.cname.edge-router.test/api/storefront/bootstrap');
    expect(cnameSubProbe.status).toBe(404);

    // 创建两个分站 A 与 B
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w22_saas',
        name: 'Wave22 旗舰分站',
        levelRank: 2,
        minRecharge: 0,
        discountRate: 0.75,
        allowCustomDomain: 1,
        maxCustomDomains: 3,
      })
      .returning();

    const activeCtx = ctx;
    async function createSubAgent(email: string, slug: string) {
      const reg = await activeCtx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
        method: 'POST',
        body: JSON.stringify({ email, password: 'Password123!' }),
      });
      await activeCtx.db.update(users).set({ role: 'agent' }).where(eq(users.id, reg.data.user.id));
      const [ag] = await activeCtx.db
        .insert(agents)
        .values({
          userId: reg.data.user.id,
          tierId: tier.id,
          slug,
          brandName: `Brand ${slug}`,
          apiKey: `ak_w22_${slug}`,
          status: 'active',
        })
        .returning();
      return { token: reg.data.token, userId: reg.data.user.id, agent: ag };
    }

    const subA = await createSubAgent('w22-sub-a@example.test', 'w22suba');
    const subB = await createSubAgent('w22-sub-b@example.test', 'w22subb');

    // 分站尝试绑定 *.workers.dev 必须被 400 拦截
    const bindWorkersDev = await ctx.jsonRequest('http://w22suba.localhost/api/agent/domains', {
      method: 'POST',
      headers: { Authorization: `Bearer ${subA.token}` },
      body: JSON.stringify({ hostname: 'hijack.workers.dev' }),
    });
    expect(bindWorkersDev.status).toBe(400);

    // 分站 A 绑定 shop-transfer.example，管理员传入非法到期时间须返回 400 拒绝，传入合法时间批准激活
    const bindDom = await ctx.jsonRequest<{ domain: { id: number } }>(
      'http://w22suba.localhost/api/agent/domains',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${subA.token}` },
        body: JSON.stringify({ hostname: 'shop-transfer.example', is_primary: true }),
      }
    );
    expect(bindDom.status).toBe(200);
    const domId = bindDom.data.domain.id;

    const badExpiryRes = await ctx.jsonRequest(`/api/admin/domains/${domId}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'approve', expires_at: 'not-a-valid-date' }),
    });
    expect(badExpiryRes.status).toBe(400);

    const approveOk = await ctx.jsonRequest(`/api/admin/domains/${domId}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        action: 'approve',
        expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      }),
    });
    expect(approveOk.status).toBe(200);

    // 验证即使数据库存在历史 ISO 带 'T' 的已过期时间（同日较早时刻），findPrimaryActiveHostname / resolveAgentTargetOrigin 也不会误判为未过期主域
    const pastSameDayIso = new Date(Date.now() - 120_000).toISOString();
    expect(isDomainExpiryPassed('corrupted-timestamp')).toBe(true);
    await ctx.db.update(tenantDomains).set({ expiresAt: pastSameDayIso }).where(eq(tenantDomains.id, domId));
    const ssoOriginWhenExpired = await resolveAgentTargetOrigin(
      ctx.env,
      new Request('https://main.accthub.example/api/auth/sso'),
      { id: subA.agent.id, slug: subA.agent.slug }
    );
    expect(ssoOriginWhenExpired).toBe('https://w22suba.stores.accthub.example');

    // 重新恢复未来有效期，配置分站 A 的 OAuth callback_base_url = https://shop-transfer.example
    const futureUtcSql = new Date(Date.now() + 86_400_000).toISOString().replace('T', ' ').slice(0, 19);
    await ctx.db.update(tenantDomains).set({ expiresAt: futureUtcSql }).where(eq(tenantDomains.id, domId));

    const saveOAuthA = await ctx.jsonRequest('https://shop-transfer.example/api/agent/oauth/config', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${subA.token}` },
      body: JSON.stringify({
        callback_base_url: 'https://shop-transfer.example',
        providers: {
          github: { enabled: true, client_id: 'GH_SUB_A', client_secret: 'GH_SUB_A_SECRET' },
        },
      }),
    });
    expect(saveOAuthA.status).toBe(200);

    // 域名有效期内在分站 A 发起 OAuth start 正常成功，保存一条在途 state
    const startBeforeRevoke = await ctx.jsonRequest<{ authorize_url: string }>(
      'https://shop-transfer.example/api/auth/oauth/start',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'github', mode: 'login', redirect_path: '/account' }),
      }
    );
    expect(startBeforeRevoke.status).toBe(200);
    const inFlightState = new URL(startBeforeRevoke.data.authorize_url).searchParams.get('state') || '';
    expect(inFlightState).toMatch(/^oas_/);

    // 攻击场景：分站 A 解绑 shop-transfer.example，随后分站 B 绑定并由管理员批准激活该域名！
    await ctx.jsonRequest(`http://w22suba.localhost/api/agent/domains/${domId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${subA.token}` },
    });
    const bindByB = await ctx.jsonRequest<{ domain: { id: number } }>(
      'http://w22subb.localhost/api/agent/domains',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${subB.token}` },
        body: JSON.stringify({ hostname: 'shop-transfer.example', is_primary: true }),
      }
    );
    expect(bindByB.status).toBe(200);
    await ctx.jsonRequest(`/api/admin/domains/${bindByB.data.domain.id}/authorize`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ action: 'approve' }),
    });

    // 此时分站 A 虽仍残留旧 callback_base_url='https://shop-transfer.example'，存在以下两类风险：
    // 在分站 A 的二级域发起 OAuth start 须 403 硬拦截，不会把 redirect_uri 指向已过户给分站 B 的域名
    const startAfterTransfer = await ctx.jsonRequest(
      'https://w22suba.stores.accthub.example/api/auth/oauth/start',
      {
        method: 'POST',
        body: JSON.stringify({ provider: 'github', mode: 'login' }),
      }
    );
    expect(startAfterTransfer.status).toBe(403);

    // 过户前签发的存量 inFlightState 若回落到分站 A 的二级域 callback，因 returnOrigin 已归属分站 B，须 403 硬拦截且不会外泄 ticket
    const cbAfterTransfer = await ctx.request(
      `https://w22suba.stores.accthub.example/api/auth/oauth/github/callback?code=CODE1&state=${encodeURIComponent(inFlightState)}`
    );
    expect(cbAfterTransfer.status).toBe(403);

    // 并发首次 OAuth 登录自动注册：清空旧 callback_base_url 后并发完成两次同一 GitHub 身份回调，验证仅创建 1 个账号、仅发放 1 笔 ¥8 体验金
    await ctx.jsonRequest('https://w22suba.stores.accthub.example/api/agent/oauth/config', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${subA.token}` },
      body: JSON.stringify({
        callback_base_url: '',
        providers: {
          github: { enabled: true, client_id: 'GH_SUB_A', client_secret: 'GH_SUB_A_SECRET' },
        },
      }),
    });

    const [st1, st2] = await Promise.all([
      ctx.jsonRequest<{ authorize_url: string }>(
        'https://w22suba.stores.accthub.example/api/auth/oauth/start',
        { method: 'POST', body: JSON.stringify({ provider: 'github', mode: 'login' }) }
      ),
      ctx.jsonRequest<{ authorize_url: string }>(
        'https://w22suba.stores.accthub.example/api/auth/oauth/start',
        { method: 'POST', body: JSON.stringify({ provider: 'github', mode: 'login' }) }
      ),
    ]);
    const s1 = new URL(st1.data.authorize_url).searchParams.get('state') || '';
    const s2 = new URL(st2.data.authorize_url).searchParams.get('state') || '';

    const realFetch = globalThis.fetch;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes('github.com/login/oauth/access_token')) {
          return new Response(JSON.stringify({ access_token: 'gho_w22_tok' }), { status: 200 });
        }
        if (url.includes('api.github.com/user/emails')) {
          return new Response(JSON.stringify([]), { status: 200 });
        }
        if (url.includes('api.github.com/user')) {
          return new Response(JSON.stringify({ id: 99887766, login: 'w22_racer' }), { status: 200 });
        }
        return realFetch(input, init);
      })
    );

    const [cb1, cb2] = await Promise.all([
      ctx.request(
        `https://w22suba.stores.accthub.example/api/auth/oauth/github/callback?code=C1&state=${encodeURIComponent(s1)}`
      ),
      ctx.request(
        `https://w22suba.stores.accthub.example/api/auth/oauth/github/callback?code=C2&state=${encodeURIComponent(s2)}`
      ),
    ]);
    expect(cb1.status).toBe(302);
    expect(cb2.status).toBe(302);
    const t1 = new URL(cb1.headers.get('location') || '').searchParams.get('ticket') || '';
    const t2 = new URL(cb2.headers.get('location') || '').searchParams.get('ticket') || '';
    expect(t1).toMatch(/^aho_/);
    expect(t2).toMatch(/^aho_/);

    const ex1 = await ctx.jsonRequest<{ user: { id: number; balance: number } }>(
      'https://w22suba.stores.accthub.example/api/auth/oauth/exchange',
      { method: 'POST', body: JSON.stringify({ ticket: t1 }) }
    );
    const ex2 = await ctx.jsonRequest<{ user: { id: number; balance: number } }>(
      'https://w22suba.stores.accthub.example/api/auth/oauth/exchange',
      { method: 'POST', body: JSON.stringify({ ticket: t2 }) }
    );
    expect(ex1.status).toBe(200);
    expect(ex2.status).toBe(200);
    expect(ex1.data.user.id).toBe(ex2.data.user.id);
    expect(ex1.data.user.balance).toBe(50);

    const welcomeTxs = await ctx.db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, ex1.data.user.id));
    expect(welcomeTxs).toHaveLength(1);
  });

  it('3. [子域 #3] 分站直收跨账本错配硬拦截 + 底价已退订单二次补发强制清理旧事件对重新实扣防免单', async () => {
    ctx = createTestApp();
    const prod = await seedCatalogProduct(ctx, { basePrice: 100 });
    await ctx.db.insert(productCards).values({
      ownerAgentId: 0,
      productId: prod.id,
      specId: 'std',
      cardContent: 'W22-DC-REAL-CARD-01',
      status: 'available',
    });

    // createPaymentIntent 禁止 settlementMode='tenant_direct_collect' 与 paymentOwnerAgentId=0 错配
    await expect(
      createPaymentIntent(ctx.env, {
        bizType: 'order',
        bizRef: 'AH-W22-MISMATCH',
        userId: null,
        siteAgentId: 1,
        paymentOwnerAgentId: 0,
        settlementMode: 'tenant_direct_collect',
        provider: 'epay',
        amountCny: 100,
        subject: 'Mismatch Test',
        originUrl: 'https://accthub.test',
        returnUrl: 'https://accthub.test/orders',
      })
    ).rejects.toThrow(/不一致/);

    // 构造二级分销链：上级代理 P（0.6 折） -> 下级分站 S（0.7 折，拿货底价 ¥70，上级极差 ¥10）
    const [tParent, tChild] = await ctx.db
      .insert(agentTiers)
      .values([
        {
          ownerAgentId: 0,
          code: 'w22_p',
          name: '总代',
          levelRank: 3,
          minRecharge: 0,
          discountRate: 0.6,
          allowOwnPayment: 1,
        },
        {
          ownerAgentId: 0,
          code: 'w22_c',
          name: '分站',
          levelRank: 2,
          minRecharge: 0,
          discountRate: 0.7,
          allowOwnPayment: 1,
        },
      ])
      .returning();

    const regP = await ctx.jsonRequest<{ user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w22-parent@example.test', password: 'Password123!' }),
    });
    const regS = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w22-seller@example.test', password: 'Password123!' }),
    });
    // regP 与 regS 注册各带 ¥50 体验金流水；为 regS 补记 +¥20 充值流水使其余额为 ¥70 以满足双式记账守恒
    await ctx.db.update(users).set({ role: 'agent' }).where(eq(users.id, regP.data.user.id));
    await ctx.db.update(users).set({ role: 'agent', balance: 70 }).where(eq(users.id, regS.data.user.id));
    await ctx.db.insert(walletTransactions).values({
      userId: regS.data.user.id,
      type: 'recharge',
      amount: 20,
      balanceAfter: 70,
      refNo: 'TOPUP-W22-SELLER',
      note: '站长预存拿货金',
    });

    const [parentAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: regP.data.user.id,
        tierId: tParent.id,
        slug: 'w22parent',
        brandName: 'Parent',
        apiKey: 'ak_w22_p',
        status: 'active',
      })
      .returning();
    const [sellerAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: regS.data.user.id,
        parentAgentId: parentAgent.id,
        tierId: tChild.id,
        slug: 'w22seller',
        brandName: 'Seller',
        apiKey: 'ak_w22_s',
        status: 'active',
      })
      .returning();

    const orderNo = 'AH-W22-DC-RETRY-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'AHQ-W22-DC-RETRY-01',
      agentId: sellerAgent.id,
      tenantSlug: sellerAgent.slug,
      contactEmail: 'dc-buyer@example.test',
      productId: prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'epay',
      status: 'processing',
    });

    // 模拟第一轮尝试：已扣除站长底价 ¥70（70 -> 0），随后因瞬时异常在 processing 态退还底价 ¥70（0 -> 70）并回退至 awaiting_agent_funding
    const firstDeduct = await deductAgentDirectCollectFloorAtomic(ctx.env, ctx.db, {
      orderNo,
      sellingAgentId: sellerAgent.id,
      baseMainTotal: 100,
      totalAmount: 120,
    });
    expect(firstDeduct.funded).toBe(true);
    expect(firstDeduct.floorAmount).toBe(70);

    const refunded = await refundDirectCollectFloorAtomicRepo(ctx.db, {
      orderNo,
      sellingUserId: regS.data.user.id,
    });
    expect(refunded).toBe(true);
    await ctx.db.update(orders).set({ status: 'awaiting_agent_funding' }).where(eq(orders.orderNo, orderNo));

    // 确认此时 wallet_events 中同时存在 direct-collect-floor 与 direct-collect-floor-refund，且站长余额已回到 ¥70
    const [sellerBeforeRetry] = await ctx.db.select().from(users).where(eq(users.id, regS.data.user.id));
    expect(sellerBeforeRetry.balance).toBe(70);
    expect(
      await ctx.db
        .select()
        .from(walletEvents)
        .where(and(eq(walletEvents.eventKey, walletEventKey('direct-collect-floor', orderNo))))
    ).toHaveLength(1);

    // 第二轮站长通过 HTTP 接口点击补扣发卡：须真实重扣站长 ¥70（余额从 70 变为 0），上级获得极差 ¥10（50 -> 60），订单交付卡密
    const ssoRes = await ctx.jsonRequest<{ ticket: string }>('/api/auth/sso/issue', {
      method: 'POST',
      headers: { Authorization: `Bearer ${regS.data.token}` },
      body: JSON.stringify({ redirect_path: '/agent' }),
    });
    expect(ssoRes.status).toBe(200);
    const sellerSubSession = await ctx.jsonRequest<{ token: string }>(
      'http://w22seller.localhost/api/auth/sso/exchange',
      {
        method: 'POST',
        body: JSON.stringify({ ticket: ssoRes.data.ticket }),
      }
    );
    expect(sellerSubSession.status).toBe(200);

    const retryRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `http://w22seller.localhost/api/agent/orders/${orderNo}/retry-funding`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerSubSession.data.token}` },
      }
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.data.ok).toBe(true);
    expect(retryRes.data.status).toBe('delivered');

    const [sellerAfter] = await ctx.db.select().from(users).where(eq(users.id, regS.data.user.id));
    const [parentAfter] = await ctx.db.select().from(users).where(eq(users.id, regP.data.user.id));
    const [ordAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(sellerAfter.balance).toBe(0);
    expect(parentAfter.balance).toBe(60);
    expect(ordAfter.status).toBe('delivered');
    expect(ordAfter.commissionAmount).toBe(10);
    expect(await readDeliveryPayload(ctx.env, orderNo, ordAfter.deliveredPayload)).toBe(
      'W22-DC-REAL-CARD-01'
    );

    await assertAllSevenFinanceChecksPass(ctx);
  });
});
