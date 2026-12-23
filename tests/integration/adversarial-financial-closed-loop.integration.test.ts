import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  coupons,
  orderRefunds,
  orders,
  outboundWebhooks,
  productCards,
  products,
  promoTransactions,
  tenantPaymentPlugins,
  userSessions,
  users,
  walletEvents,
  walletTransactions,
} from '../../worker/db/schema/index';
import { walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { mapAgentRow } from '../../worker/domains/auth/auth.repo';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { retryAgentOrderFunding } from '../../worker/domains/payment/tenant-payment.service';
import { computeWebhookHmacHex } from '../../worker/domains/webhooks/webhooks.service';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('全链路金融账本守恒与多租户边界对抗集成测试（真实 SQLite/D1）', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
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

  it('1. 外部 Webhook 异步回填交付：自动补结算 S8 延迟代理分润，且在途退款 (order_refunds) 原子阻断双花发货与总控强发', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai-adv', name: 'AI 席位', nameEn: 'AI Seats', sortOrder: 1, isActive: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'pro-adv', name: 'Pro 订阅', nameEn: 'Pro', isActive: 1 })
      .returning();
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'gold_adv',
        name: '金牌分站',
        levelRank: 2,
        minRecharge: 0,
        discountRate: 0.7,
        commissionRate: 0,
        subOverrideRate: 0,
        maxSubAgents: 20,
      })
      .returning();

    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'subowner@example.test',
        displayName: 'SubOwner',
        passwordHash: await hashPassword('AgentPass123!'),
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [subAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        tierId: tier.id,
        depth: 1,
        ancestorPath: '/',
        slug: 'subadv',
        brandName: 'SubAdv 分站',
        markupPercent: 20,
        apiKey: 'ah_subadv_test_key',
        status: 'active',
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'adv-upstream-seat',
        title: '对抗测试上游席位',
        titleEn: 'Adversarial Seat',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 20,
        deliveryType: 'manual',
        specsJson: JSON.stringify([{ id: 'std', name: '月卡', price: 100 }]),
        isActive: 1,
      })
      .returning();

    const hookSecret = 'whsec_adversarial_secret_key_2026';
    await ctx.db.insert(outboundWebhooks).values({
      ownerAgentId: 0,
      name: '异步履约回填网关',
      url: 'https://fulfill.example.com/hook',
      secretEnc: await encryptSecret(ctx.env, hookSecret),
      eventsJson: JSON.stringify(['order.created', 'order.delivered']),
      enabled: 1,
      allowFulfillOverride: 1,
    });

    // 模拟一笔分站零售订单处于 upstream_pending（尚未结算延迟分润，零售 120、主站标价 100、7折底价 70 -> 应得分润 50）
    await ctx.db.insert(orders).values({
      orderNo: 'AH-ADV-WH-001',
      publicOrderNo: 'AHQ-ADV-WH-001',
      agentId: subAgent.id,
      tenantSlug: subAgent.slug,
      contactEmail: 'buyer1@example.test',
      productId: prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: prod.title,
      specId: 'std',
      specName: '月卡',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      commissionAmount: 0,
      paymentMethod: 'epay',
      channel: 'web',
      status: 'upstream_pending',
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const body1 = JSON.stringify({ order_no: 'AH-ADV-WH-001', delivered_payload: 'CARD-WH-DELIVERED-001' });
    const sig1 = await computeWebhookHmacHex(hookSecret, ts, body1);
    const cbRes1 = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${sig1}`,
      },
      body: body1,
    });
    expect(cbRes1.status).toBe(200);

    const [ord1] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-ADV-WH-001'));
    expect(ord1.status).toBe('delivered');
    expect(ord1.commissionAmount).toBe(50);
    const [agentUserAfter] = await ctx.db.select().from(users).where(eq(users.id, agentUser.id));
    expect(agentUserAfter.balance).toBe(50);
    const ledgers = await ctx.db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, 'AH-ADV-WH-001'));
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0]?.amount).toBe(50);

    // 模拟第二笔 fulfillment_failed 订单已发起在途 Stripe 退款 (status = 'submitting')
    await ctx.db.insert(orders).values({
      orderNo: 'AH-ADV-REFUND-RACE',
      publicOrderNo: 'AHQ-ADV-REFUND-RACE',
      agentId: subAgent.id,
      tenantSlug: subAgent.slug,
      contactEmail: 'buyer2@example.test',
      productId: prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: prod.title,
      specId: 'std',
      specName: '月卡',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      commissionAmount: 0,
      paymentMethod: 'stripe',
      channel: 'web',
      status: 'fulfillment_failed',
    });
    await ctx.db.insert(orderRefunds).values({
      orderNo: 'AH-ADV-REFUND-RACE',
      operationId: 'op_stripe_refund_inflight',
      siteAgentId: subAgent.id,
      mode: 'automatic',
      route: 'original_payment',
      status: 'submitting',
      provider: 'stripe',
      originalPayment: 'stripe',
      currency: 'USD',
      amount: 16.5,
      amountCny: 120,
    });

    // 外部 Webhook 回调与总控人工确认发货均必须被 409 原子拦截，杜绝钱货两失！
    const body2 = JSON.stringify({
      order_no: 'AH-ADV-REFUND-RACE',
      delivered_payload: 'CARD-SHOULD-NEVER-DELIVER',
    });
    const sig2 = await computeWebhookHmacHex(hookSecret, ts, body2);
    const cbRace = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${sig2}`,
      },
      body: body2,
    });
    expect(cbRace.status).toBe(409);

    const adminManualRace = await ctx.jsonRequest('/api/admin/orders/AH-ADV-REFUND-RACE/manual-confirm', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ manual_payload: 'MANUAL-CARD-BLOCKED', note: '测试并发退款拦截' }),
    });
    expect(adminManualRace.status).toBe(409);

    const [ord2] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-ADV-REFUND-RACE'));
    expect(ord2.status).toBe('fulfillment_failed');
    expect(ord2.deliveredPayload).toBe('');

    await assertAllSevenFinanceChecksPass(ctx);
  });

  it('2. 口令保护商品零泄密 + 代理批发防推广金套现 + retryAgentOrderFunding 组合套餐履约与七重资金守恒', async () => {
    ctx = createTestApp();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'g2', name: '主力组', nameEn: 'Core', sortOrder: 1, isActive: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'c2', name: '主力分类', nameEn: 'Cat', isActive: 1 })
      .returning();
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'pro_partner',
        name: '核心分站',
        levelRank: 2,
        minRecharge: 0,
        discountRate: 0.8,
        commissionRate: 0,
        subOverrideRate: 0,
        maxSubAgents: 20,
        allowOwnPayment: 1,
        allowPrivateProducts: 1,
      })
      .returning();

    // 创建 L1 分站站长并记入初始充值流水（保证钱包余额与账本严格守恒）
    const [l1User] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'l1@example.test',
        displayName: 'L1',
        passwordHash: await hashPassword('Pass123456!'),
        role: 'agent',
        balance: 300,
        promoBalance: 100,
      })
      .returning();
    await ctx.db.insert(walletTransactions).values({
      userId: l1User.id,
      type: 'recharge',
      amount: 300,
      balanceAfter: 300,
      refNo: 'INIT-L1-300',
      note: '初始本金',
    });
    await ctx.db.insert(promoTransactions).values({
      userId: l1User.id,
      type: 'earn',
      amount: 100,
      balanceAfter: 100,
      refNo: 'INIT-PROMO-100',
      note: '推广奖励金',
    });
    const [l1Agent] = await ctx.db
      .insert(agents)
      .values({
        userId: l1User.id,
        tierId: tier.id,
        depth: 1,
        ancestorPath: '/',
        slug: 'l1shop',
        brandName: 'L1 优选',
        markupPercent: 25,
        apiKey: 'ah_l1_key_test',
        status: 'active',
        allowOwnPaymentOverride: 1,
      })
      .returning();

    // 1) 创建口令保护商品（含成本底线钳位阶梯价、秒杀、规格库存）
    const [lockedProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'secret-vip-box',
        title: 'VIP 私密盲盒',
        titleEn: 'VIP Secret Box',
        basePrice: 100,
        costPrice: 78,
        stockMode: 'cards',
        deliveryType: 'auto',
        accessPassword: 'VIP-9988-UNLOCK',
        specsJson: JSON.stringify([{ id: 'std', name: '独享版', price: 100, cost_price: 78 }]),
        tierPricingJson: JSON.stringify([{ min_qty: 5, discount_rate: 0.6 }]),
        flashSalePrice: 66,
        flashSaleEndAt: '2099-01-01 00:00:00',
        groupBuyEnabled: 1,
        groupBuyPrice: 55,
        groupBuySize: 2,
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values({
      productId: lockedProd.id,
      specId: 'std',
      cardContent: await encryptSecret(ctx.env, 'VIP-CARD-SECRET-1', 'product-card'),
      status: 'available',
    });
    await ctx.db.insert(coupons).values({
      ownerAgentId: 0,
      code: 'VIP10',
      name: '立减10元',
      discountType: 'fixed',
      discountValue: 10,
      isActive: 1,
    });

    // 未传口令访问详情：不得泄露 available_stock、specs、tier_pricing、bulk_tier_unit_prices(78元成本)、flash_sale、group_buy
    const lockedDetail = await ctx.jsonRequest<{
      access_locked: boolean;
      product: {
        available_stock: number;
        specs: unknown[];
        tier_pricing: unknown[];
        bulk_tier_unit_prices?: Record<number, number>;
        flash_sale: { enabled: boolean; price: number | null };
        group_buy: { enabled: boolean; price: number | null };
      };
    }>(`/api/storefront/products/${lockedProd.id}`);
    expect(lockedDetail.status).toBe(200);
    expect(lockedDetail.data.access_locked).toBe(true);
    expect(lockedDetail.data.product.available_stock).toBe(0);
    expect(lockedDetail.data.product.specs).toEqual([]);
    expect(lockedDetail.data.product.tier_pricing).toEqual([]);
    expect(lockedDetail.data.product.bulk_tier_unit_prices).toBeUndefined();
    expect(lockedDetail.data.product.flash_sale.enabled).toBe(false);
    expect(lockedDetail.data.product.group_buy.enabled).toBe(false);
    expect(JSON.stringify(lockedDetail.data)).not.toContain('78');

    // 未传口令调用 /coupons/validate 与 /checkout/preview 必须被 403 拒绝，传正确口令后放行
    const lockedCoupon = await ctx.jsonRequest('/api/storefront/coupons/validate', {
      method: 'POST',
      body: JSON.stringify({ code: 'VIP10', subtotal: 100, product_id: lockedProd.id, spec_id: 'std' }),
    });
    expect(lockedCoupon.status).toBe(403);

    const lockedPreview = await ctx.jsonRequest('/api/storefront/checkout/preview', {
      method: 'POST',
      body: JSON.stringify({ product_id: lockedProd.id, spec_id: 'std', quantity: 1 }),
    });
    expect(lockedPreview.status).toBe(403);

    const unlockedPreview = await ctx.jsonRequest<{ unit_price: number }>(
      '/api/storefront/checkout/preview',
      {
        method: 'POST',
        body: JSON.stringify({
          product_id: lockedProd.id,
          spec_id: 'std',
          quantity: 1,
          access_code: 'VIP-9988-UNLOCK',
        }),
      }
    );
    expect(unlockedPreview.status).toBe(200);
    expect(unlockedPreview.data.unit_price).toBe(66);

    // 2) 代理在主站以批发身份 (8折 = 80元) 下单并传 use_promo_balance: true：严禁抵扣推广消费金！
    const [normalProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'std-sub-item',
        title: '标准代销席位',
        titleEn: 'Standard Seat',
        basePrice: 100,
        stockMode: 'cards',
        deliveryType: 'auto',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      {
        productId: normalProd.id,
        specId: 'std',
        cardContent: await encryptSecret(ctx.env, 'NORM-CARD-1', 'product-card'),
        status: 'available',
      },
      {
        productId: normalProd.id,
        specId: 'std',
        cardContent: await encryptSecret(ctx.env, 'NORM-CARD-2', 'product-card'),
        status: 'available',
      },
    ]);

    const l1Login = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'l1@example.test', password: 'Pass123456!' }),
    });
    const wholesaleOrder = await ctx.jsonRequest<{
      order: { unit_price: number; promo_used_amount: number; total_amount: number; status: string };
    }>('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${l1Login.data.token}` },
      body: JSON.stringify({
        product_id: normalProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'l1@example.test',
        payment_method: 'balance',
        use_promo_balance: true,
      }),
    });
    expect(wholesaleOrder.status).toBe(200);
    expect(wholesaleOrder.data.order.unit_price).toBe(80);
    expect(wholesaleOrder.data.order.promo_used_amount).toBe(0);
    expect(wholesaleOrder.data.order.total_amount).toBe(80);

    // 3) retryAgentOrderFunding 支持组合套餐 (bundleItems) 补扣底价并自动发卡，保持 7 项财务守恒
    const [bundleProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'combo-pack',
        title: '双件组合套餐',
        titleEn: 'Combo Pack',
        basePrice: 100,
        stockMode: 'cards',
        deliveryType: 'auto',
        specsJson: JSON.stringify([{ id: 'std', name: '套餐版', price: 100 }]),
        bundleItemsJson: JSON.stringify([{ product_id: normalProd.id, spec_id: 'std', quantity: 1 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(tenantPaymentPlugins).values({
      ownerAgentId: l1Agent.id,
      pluginId: 'epay',
      enabled: 1,
      configJson: '{}',
    });
    await ctx.db.insert(orders).values({
      orderNo: 'AH-RETRY-BUNDLE-01',
      publicOrderNo: 'AHQ-RETRY-BUNDLE-01',
      agentId: l1Agent.id,
      tenantSlug: l1Agent.slug,
      contactEmail: 'bundle-buyer@example.test',
      productId: bundleProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: bundleProd.title,
      specId: 'std',
      specName: '套餐版',
      quantity: 1,
      unitPrice: 125,
      totalAmount: 125,
      commissionAmount: 0,
      paymentMethod: 'epay',
      channel: 'web',
      status: 'awaiting_agent_funding',
    });

    const retryRes = await retryAgentOrderFunding(
      ctx.env,
      {
        user: {
          id: l1User.id,
          site_agent_id: 0,
          email: l1User.email,
          display_name: l1User.displayName,
          role: 'agent',
          balance: 220,
          total_recharged: 300,
          referral_code: null,
          promo_balance: 100,
        },
        agent: mapAgentRow(l1Agent),
        agentRow: l1Agent,
        tier: null,
        tenant: {
          isSubAgent: true,
          agentId: l1Agent.id,
          ownerUserId: l1User.id,
          slug: l1Agent.slug,
          brandName: l1Agent.brandName,
          brandTagline: '',
          supportLabel: null,
          supportUrl: null,
          supportNote: null,
          announcementBanner: '',
          markupPercent: 25,
          commissionRate: 0,
          resolvedVia: 'local_subdomain',
          capabilities: {
            allow_custom_domain: true,
            max_custom_domains: 3,
            allow_private_products: true,
            allow_own_payment: true,
            show_api_docs: true,
            inherit_platform_help: true,
          },
        },
      },
      'AH-RETRY-BUNDLE-01',
      'http://l1shop.localhost'
    );
    expect(retryRes.ok).toBe(true);
    expect(retryRes.status).toBe('delivered');
    const floorEvt = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, walletEventKey('direct-collect-floor', 'AH-RETRY-BUNDLE-01')));
    expect(floorEvt).toHaveLength(1);
    expect(floorEvt[0]?.amount).toBe(80);

    await assertAllSevenFinanceChecksPass(ctx);
  });

  it('3. Wave 2 纵深审计闭环：SQL LIKE 通配符防全表枚举、改密会话物理清空、分站找回密码零主站反溯源泄露与路径参数 NaN 拦截', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();

    // 1) 注册两名会员：一名正常邮箱，一名含字面量下划线与百分号特征的昵称
    const regA = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'normal.alice@example.test',
        password: 'Password123!',
        display_name: 'Alice Normal',
      }),
    });
    const regB = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'special.bob@example.test',
        password: 'Password123!',
        display_name: 'Bob_100%_VIP',
      }),
    });
    expect(regA.status).toBe(200);
    expect(regB.status).toBe(200);

    // 搜索 q=% 时必须仅匹配名字真实包含 % 的 Bob_100%_VIP，严禁作为 SQL 通配符扫出全表会员！
    const searchPercent = await ctx.jsonRequest<{ total: number; items: Array<{ email: string }> }>(
      '/api/admin/members?q=%25&page=1&page_size=20',
      { headers: adminAuth }
    );
    expect(searchPercent.status).toBe(200);
    expect(searchPercent.data.total).toBe(1);
    expect(searchPercent.data.items[0]?.email).toBe('special.bob@example.test');

    // 2) 会员在 /api/account/password 修改密码后，user_sessions 表中旧会话行必须被物理清空且旧 Token 立即失效
    const sessionsBefore = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, regA.data.user.id));
    expect(sessionsBefore.length).toBeGreaterThanOrEqual(1);

    const changePwd = await ctx.jsonRequest('/api/account/password', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${regA.data.token}` },
      body: JSON.stringify({
        current_password: 'Password123!',
        new_password: 'NewStrongPassword456!',
      }),
    });
    expect(changePwd.status).toBe(200);

    const sessionsAfter = await ctx.db
      .select()
      .from(userSessions)
      .where(eq(userSessions.userId, regA.data.user.id));
    expect(sessionsAfter).toHaveLength(0);

    const oldTokenCheck = await ctx.jsonRequest('/api/account/summary', {
      headers: { Authorization: `Bearer ${regA.data.token}` },
    });
    expect(oldTokenCheck.status).toBe(401);

    // 3) 分站未配发信通道时请求 forgot-password 不会回退调用主站发信配置（零反溯源泄露 + 主站阳性对照）
    const saveMainMail = await ctx.jsonRequest('/api/admin/mail-config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        enabled: true,
        auto_send_order: true,
        auto_send_restock: true,
        provider: 'custom_webhook',
        from_name: 'Secret Main Platform HQ',
        from_email: 'main-platform@secret-hq.com',
        reply_to: '',
        api_key: 'wh_key_test',
        api_endpoint: 'https://mailhook.example.com/main-leak-detector',
        mailgun_domain: '',
        footer_note: '',
        order_email_subject_tpl: '',
        order_email_body_tpl: '',
      }),
    });
    expect(saveMainMail.status).toBe(200);
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'starter_w2',
        name: '标准分站',
        levelRank: 1,
        minRecharge: 0,
        discountRate: 0.85,
        commissionRate: 0,
        subOverrideRate: 0,
        maxSubAgents: 10,
      })
      .returning();
    const [subAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: regB.data.user.id,
        tierId: tier.id,
        depth: 1,
        ancestorPath: '/',
        slug: 'whitelabelsub',
        brandName: '独立白牌分站',
        markupPercent: 20,
        apiKey: 'ah_wl_sub_key',
        status: 'active',
      })
      .returning();
    await ctx.jsonRequest('http://whitelabelsub.localhost/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'submember@example.test',
        password: 'Password123!',
      }),
    });
    expect(subAgent.id).toBeGreaterThan(0);

    const outboundCalls: string[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      outboundCalls.push(urlStr);
      if (urlStr === 'https://mailhook.example.com/main-leak-detector') {
        return new Response('{"ok":true}', { status: 200 });
      }
      return origFetch(input, init);
    }) as typeof fetch;
    try {
      // 阳性对照：主站会员找回密码确实触发主站发信网关
      const mainForgot = await ctx.jsonRequest('/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email: 'special.bob@example.test' }),
      });
      expect(mainForgot.status).toBe(200);
      expect(outboundCalls).toContain('https://mailhook.example.com/main-leak-detector');

      // 阴性对抗：白牌分站未配发信通道时找回密码，严禁回退穿透至主站发信网关
      outboundCalls.length = 0;
      const subForgot = await ctx.jsonRequest('http://whitelabelsub.localhost/api/auth/forgot-password', {
        method: 'POST',
        body: JSON.stringify({ email: 'submember@example.test' }),
      });
      expect(subForgot.status).toBe(200);
      expect(outboundCalls).not.toContain('https://mailhook.example.com/main-leak-detector');
    } finally {
      globalThis.fetch = origFetch;
    }

    // 4) 上游管理路由非法非数字路径参数必须返回 400 而非穿透 NaN
    const badUpstreamId = await ctx.jsonRequest('/api/admin/upstreams/not-a-number/test', {
      method: 'POST',
      headers: adminAuth,
    });
    expect(badUpstreamId.status).toBe(400);

    await assertAllSevenFinanceChecksPass(ctx);
  });
});
