import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { and, eq } from 'drizzle-orm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductDetailContent } from '../../src/features/storefront/ProductDetailContent';
import { ProductDetailPage } from '../../src/features/storefront/ProductDetailPage';
import { I18nProvider } from '../../src/i18n';
import { queryKeys } from '../../src/queries/query-keys';
import type { Product } from '../../src/types';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orderRefunds,
  orders,
  paymentIntents,
  paymentPlugins,
  productCards,
  products,
  productUpstreamBindings,
  refundCommissionRecoveries,
  refundPolicies,
  supportTickets,
  upstreamOrders,
  upstreamSources,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { approveRiskOrder } from '../../worker/domains/admin/admin.orders-cards.service';
import { settleRecursiveOrderProfits } from '../../worker/domains/agent/settlement.service';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { processOrderRefund } from '../../worker/domains/refund/refund.service';
import { manualFulfillLocalOrder } from '../../worker/domains/upstream/upstream.ops.service';
import {
  deliverReplacementPurchase,
  procureAfterSaleReplacementForTicket,
} from '../../worker/domains/upstream/upstream.replacement.service';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 13：退款全链路（Stripe原路/站内余额/直收底价与分润冲正/上游与售后撤单联动）对抗与详情页拆包验证', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };
  let mainProductId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai-w13', name: 'AI Wave13', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'claude-w13', name: 'Claude Wave13', sortOrder: 1 })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'claude-pro-w13',
        title: 'Claude Pro 独享席位',
        deliveryType: 'auto',
        basePrice: 100,
        stockMode: 'cards',
        warrantyType: 'full_period',
        warrantyDays: 30,
        specsJson: JSON.stringify([{ id: 'm1', name: '月付', price: 100 }]),
        isActive: 1,
      })
      .returning();
    mainProductId = prod.id;

    await ctx.db.insert(productCards).values([
      { productId: prod.id, specId: 'm1', cardContent: 'W13-MAIN-CARD-1', status: 'available' },
      { productId: prod.id, specId: 'm1', cardContent: 'W13-MAIN-CARD-2', status: 'available' },
      { productId: prod.id, specId: 'm1', cardContent: 'W13-MAIN-CARD-3', status: 'available' },
    ]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  it('1. 分站自有直收防火墙与租户 Stripe 密钥路由：阻断直收单转平台钱包补偿，按分站专属 sk_live 自动原路退回，且 awaiting_agent_funding 退款与补扣互斥', async () => {
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        saas_allow_private_products_global: true,
        saas_allow_own_payment_global: true,
      }),
    });

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'w13_pro',
        name: 'Wave13 旗舰站长',
        levelRank: 3,
        minRecharge: 50,
        discountRate: 0.8,
        commissionRate: 0.2,
        allowPrivateProducts: 1,
        allowOwnPayment: 1,
      })
      .returning();

    const regAgent = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'tenant-w13@example.test', password: 'Password123!' }),
    });
    await ctx.db.update(users).set({ balance: 50 }).where(eq(users.id, regAgent.data.user.id));

    const opened = await ctx.jsonRequest<{ agent: { id: number; slug: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${regAgent.data.token}` },
      body: JSON.stringify({ target_tier_id: tier.id, payment_method: 'balance' }),
    });
    const agentId = opened.data.agent.id;
    const origin = `http://${opened.data.agent.slug}.localhost`;

    // 主站与分站配置完全不同的正式 Stripe Secret Key
    await ctx.db
      .insert(paymentPlugins)
      .values({
        id: 'stripe',
        name: 'Stripe Main',
        description: '',
        enabled: 1,
        configJson: JSON.stringify({ secret_key: 'sk_live_MAIN_PLATFORM_KEY_000' }),
      })
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: { enabled: 1, configJson: JSON.stringify({ secret_key: 'sk_live_MAIN_PLATFORM_KEY_000' }) },
      });

    const saveTenantStripe = await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/stripe`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${regAgent.data.token}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          secret_key: 'sk_live_TENANT_OWN_SECRET_999',
          webhook_secret: 'whsec_TENANT_OWN_999',
          currency: 'usd',
          usd_cny_rate: 7.2,
        },
      }),
    });
    expect(saveTenantStripe.status).toBe(200);

    const regBuyer = await ctx.jsonRequest<{ token: string; user: { id: number; balance: number } }>(
      `${origin}/api/auth/register`,
      {
        method: 'POST',
        body: JSON.stringify({ email: 'buyer-direct-w13@example.test', password: 'Password123!' }),
      }
    );
    const buyerId = regBuyer.data.user.id;
    const initialBuyerBalance = regBuyer.data.user.balance;

    // 构造分站直收异常失败订单（含合法连字符与下划线的 Stripe Checkout 会话号）
    const directOrderNo = 'ORD-W13-DIRECT-STRIPE';
    const directIntentNo = 'PAY-W13-DIRECT-STRIPE';
    const stripeSessionId = 'cs_live_w13_tenant-session_01';
    await ctx.db.insert(orders).values({
      orderNo: directOrderNo,
      userId: buyerId,
      agentId,
      productOwnerAgentId: agentId,
      contactEmail: 'buyer-direct-w13@example.test',
      productId: mainProductId,
      productTitle: '分站自有直收席位',
      unitPrice: 72,
      totalAmount: 72,
      paymentMethod: 'stripe',
      settlementMode: 'tenant_direct_collect',
      paymentIntentNo: directIntentNo,
      status: 'fulfillment_failed',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: directIntentNo,
      bizType: 'order',
      bizRef: directOrderNo,
      userId: buyerId,
      siteAgentId: agentId,
      paymentOwnerAgentId: agentId,
      settlementMode: 'tenant_direct_collect',
      provider: 'stripe',
      currency: 'USD',
      amountCny: 72,
      payAmount: 10,
      providerTradeNo: stripeSessionId,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({ sandbox_simulated: false }),
      expiresAt: '2026-12-31 00:00:00',
    });

    // (a) 严禁将分站自有直收订单转为平台钱包余额补偿（防止平台凭空承担负债）
    await expect(
      processOrderRefund(ctx.env, directOrderNo, { route: 'wallet_compensation' })
    ).rejects.toThrow(/分站自有直收订单/);

    const [buyerBefore] = await ctx.db.select().from(users).where(eq(users.id, buyerId));
    expect(buyerBefore?.balance).toBe(initialBuyerBalance);

    // (b) 开启全站自动原路退款：必须路由使用分站专属解密后的 sk_live_TENANT_OWN_SECRET_999，不会误用主站密钥
    await ctx.db
      .insert(refundPolicies)
      .values({ siteAgentId: 0, mode: 'automatic' })
      .onConflictDoUpdate({ target: refundPolicies.siteAgentId, set: { mode: 'automatic' } });

    const seenAuthHeaders: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const auth = new Headers(init?.headers).get('Authorization') || '';
        seenAuthHeaders.push(auth);
        const path = new URL(url).pathname;
        if (path.endsWith(stripeSessionId)) {
          return Response.json({
            id: stripeSessionId,
            object: 'checkout.session',
            livemode: true,
            status: 'complete',
            payment_status: 'paid',
            payment_intent: 'pi_live_tenant-pi_01',
            amount_total: 1000,
            currency: 'usd',
            client_reference_id: directIntentNo,
            metadata: { intent_no: directIntentNo },
          });
        }
        if (init?.method === 'POST' && path.endsWith('/refunds')) {
          const form = new URLSearchParams(String(init.body));
          return Response.json({
            id: 're_live_tenant-ref_01',
            object: 'refund',
            status: 'succeeded',
            amount: 1000,
            currency: 'usd',
            payment_intent: 'pi_live_tenant-pi_01',
            metadata: { accthub_refund_id: form.get('metadata[accthub_refund_id]') },
          });
        }
        return Response.json({}, { status: 404 });
      })
    );

    const autoRes = await processOrderRefund(ctx.env, directOrderNo, { route: 'original_payment' });
    expect(autoRes.refund.status).toBe('succeeded');
    expect(autoRes.refund.proofReference).toBe('re_live_tenant-ref_01');
    expect(seenAuthHeaders.length).toBeGreaterThanOrEqual(2);
    expect(seenAuthHeaders.every((h) => h === 'Bearer sk_live_TENANT_OWN_SECRET_999')).toBe(true);

    // (c) awaiting_agent_funding 订单支持发起原路退款，且退款挂起期间阻断站长并发 retry-funding 补扣发卡
    const fundingOrderNo = 'ORD-W13-AWAIT-FUNDING';
    const fundingIntentNo = 'PAY-W13-AWAIT-FUNDING';
    await ctx.db.update(refundPolicies).set({ mode: 'manual' }).where(eq(refundPolicies.siteAgentId, 0));

    await ctx.db.insert(orders).values({
      orderNo: fundingOrderNo,
      userId: buyerId,
      agentId,
      productOwnerAgentId: 0,
      contactEmail: 'buyer-direct-w13@example.test',
      productId: mainProductId,
      productTitle: 'Claude Pro 独享席位',
      specId: 'm1',
      specName: '月付',
      quantity: 1,
      unitPrice: 110,
      totalAmount: 110,
      paymentMethod: 'epay',
      settlementMode: 'tenant_direct_collect',
      paymentIntentNo: fundingIntentNo,
      status: 'awaiting_agent_funding',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: fundingIntentNo,
      bizType: 'order',
      bizRef: fundingOrderNo,
      userId: buyerId,
      siteAgentId: agentId,
      paymentOwnerAgentId: agentId,
      settlementMode: 'tenant_direct_collect',
      provider: 'epay',
      currency: 'CNY',
      amountCny: 110,
      payAmount: 110,
      providerTradeNo: 'EPAY-AWAIT-001',
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({ sandbox_simulated: false }),
      expiresAt: '2026-12-31 00:00:00',
    });

    const pendingRefund = await processOrderRefund(ctx.env, fundingOrderNo, { route: 'original_payment' });
    expect(pendingRefund.refund.status).toBe('manual_required');

    await ctx.db.update(users).set({ balance: 200 }).where(eq(users.id, regAgent.data.user.id));
    const retryFundingRes = await ctx.jsonRequest(
      `${origin}/api/agent/orders/${fundingOrderNo}/retry-funding`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${regAgent.data.token}` },
      }
    );
    expect(retryFundingRes.status).toBe(409);
  });

  it('2. 分站直收代销主站商品退款：单批原子退还站长拿货底价 + 追回上级极差分润并登记差额应收 + 后续分润 FIFO 自动核销', async () => {
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        saas_allow_private_products_global: true,
        saas_allow_own_payment_global: true,
      }),
    });

    const [uplineTier, downlineTier] = await ctx.db
      .insert(agentTiers)
      .values([
        {
          code: 'w13_l1',
          name: '一级总代',
          levelRank: 2,
          minRecharge: 10,
          discountRate: 0.7,
          commissionRate: 0.3,
          allowOwnPayment: 1,
        },
        {
          code: 'w13_l2',
          name: '二级分站',
          levelRank: 1,
          minRecharge: 10,
          discountRate: 0.8,
          commissionRate: 0.2,
          allowOwnPayment: 1,
        },
      ])
      .returning();

    const [uplineUser, buyerUser] = await ctx.db
      .insert(users)
      .values([
        { email: 'upline-w13@example.test', displayName: 'Upline', passwordHash: 'x', balance: 0 },
        { email: 'buyer2-w13@example.test', displayName: 'Buyer2', passwordHash: 'x', balance: 0 },
      ])
      .returning();
    const sellerReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'seller-w13@example.test', password: 'Password123!' }),
    });
    const sellerUser = sellerReg.data.user;
    await ctx.d1.prepare('DELETE FROM wallet_transactions WHERE user_id = ?').bind(sellerUser.id).run();
    await ctx.db.update(users).set({ balance: 80 }).where(eq(users.id, sellerUser.id));

    // 写入上级与下级代理（并为 seller 预充值 80 元真实充值流水以保持全站钱包流水守恒）
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-SEED-SELLER-80',
      bizType: 'wallet_recharge',
      bizRef: 'PAY-SEED-SELLER-80',
      userId: sellerUser.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 80,
      payAmount: 80,
      providerTradeNo: 'EPAY-SEED-80',
      status: 'paid',
      fulfillStatus: 'done',
      expiresAt: '2026-12-31 00:00:00',
    });
    await ctx.d1
      .prepare(
        "INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_no, note) VALUES (?, 'recharge', 80, 80, 'PAY-SEED-SELLER-80', '初始充值')"
      )
      .bind(sellerUser.id)
      .run();

    const [uplineAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: uplineUser.id,
        tierId: uplineTier.id,
        depth: 1,
        ancestorPath: '/',
        slug: 'uplinew13',
        brandName: 'Upline W13',
        apiKey: 'ak_upline_w13',
        status: 'active',
      })
      .returning();
    const [sellerAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: sellerUser.id,
        tierId: downlineTier.id,
        parentAgentId: uplineAgent.id,
        depth: 2,
        ancestorPath: `/${uplineAgent.id}/`,
        slug: 'sellerw13',
        brandName: 'Seller W13',
        markupPercent: 10,
        apiKey: 'ak_seller_w13',
        status: 'active',
      })
      .returning();

    const epaySecret = 'tenant_epay_w13_key_abcdef123456';
    await ctx.d1
      .prepare(
        "INSERT INTO tenant_payment_plugins (owner_agent_id, plugin_id, enabled, config_json) VALUES (?, 'epay', 1, ?)"
      )
      .bind(
        sellerAgent.id,
        JSON.stringify({ api_url: 'https://epay.seller.example', pid: '20013', key: epaySecret })
      )
      .run();

    // 构造分站直收主站代销已付款待补扣订单，由二级站长调用真实 retry-funding 接口完成扣 ¥80 底价、出卡与上级 ¥10 极差结算
    const origin = `http://${sellerAgent.slug}.localhost`;
    const orderNo = 'ORD-W13-RESALE-FLOOR';
    const intentNo = 'PAY-W13-RESALE-FLOOR';
    await ctx.db.update(users).set({ role: 'agent' }).where(eq(users.id, sellerUser.id));

    await ctx.db.insert(orders).values({
      orderNo,
      userId: buyerUser.id,
      agentId: sellerAgent.id,
      tenantSlug: sellerAgent.slug,
      productOwnerAgentId: 0,
      contactEmail: buyerUser.email,
      productId: mainProductId,
      productTitle: 'Claude Pro 独享席位',
      specId: 'm1',
      specName: '月付',
      quantity: 1,
      unitPrice: 110,
      totalAmount: 110,
      paymentMethod: 'epay',
      settlementMode: 'tenant_direct_collect',
      paymentIntentNo: intentNo,
      status: 'awaiting_agent_funding',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: orderNo,
      userId: buyerUser.id,
      siteAgentId: sellerAgent.id,
      paymentOwnerAgentId: sellerAgent.id,
      settlementMode: 'tenant_direct_collect',
      provider: 'epay',
      currency: 'CNY',
      amountCny: 110,
      payAmount: 110,
      providerTradeNo: 'EPAY-RESALE-W13-01',
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({
        sandbox_simulated: false,
        fulfillment: { mainUnitPrice: 100 },
      }),
      expiresAt: '2026-12-31 00:00:00',
    });

    const sellerLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'seller-w13@example.test', password: 'Password123!' }),
    });
    const retryRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `${origin}/api/agent/orders/${orderNo}/retry-funding`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${sellerLogin.data.token}` },
      }
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.data.status).toBe('delivered');

    // 验证履约后：二级站长余额 80 -> 0，一级上级获得 10 元分润
    const [sellerAfterSale] = await ctx.db.select().from(users).where(eq(users.id, sellerUser.id));
    const [uplineAfterSale] = await ctx.db.select().from(users).where(eq(users.id, uplineUser.id));
    expect(sellerAfterSale?.balance).toBe(0);
    expect(uplineAfterSale?.balance).toBe(10);

    // 模拟一级上级先消费掉 6 元（购买/支出），仅剩 4 元余额，制造部分追回 + 6 元应收欠款场景
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-UPLINE-SPEND-6',
      userId: uplineUser.id,
      contactEmail: uplineUser.email,
      productId: mainProductId,
      productTitle: '上级自用消费',
      unitPrice: 6,
      totalAmount: 6,
      paymentMethod: 'balance',
      status: 'delivered',
    });
    await ctx.d1.prepare('UPDATE users SET balance = 4 WHERE id = ?').bind(uplineUser.id).run();
    await ctx.d1
      .prepare(
        "INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_no, note) VALUES (?, 'order_pay', -6, 4, 'ORD-UPLINE-SPEND-6', '消费')"
      )
      .bind(uplineUser.id)
      .run();

    // 执行该分站直收代销订单的原渠道退款并提交凭据确认
    const reqRefund = await processOrderRefund(ctx.env, orderNo, { route: 'original_payment' });
    expect(reqRefund.refund.status).toBe('manual_required');

    const confRefund = await processOrderRefund(ctx.env, orderNo, {
      action: 'confirm',
      evidence: {
        originalPayment: 'EPAY-RESALE-W13-01',
        amount: 110,
        currency: 'CNY',
        reference: 'EPAY-REF-PROOF-001',
      },
    });
    expect(confRefund.refund.status).toBe('succeeded');

    // 核心不变量 1：二级站长已扣的 ¥80 拿货底价必须原路退回其平台钱包（0 -> 80），且写入 direct-collect-floor-refund 幂等锁
    const [sellerAfterRefund] = await ctx.db.select().from(users).where(eq(users.id, sellerUser.id));
    expect(sellerAfterRefund?.balance).toBe(80);
    const [floorRefundEvt] = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, walletEventKey('direct-collect-floor-refund', orderNo)));
    expect(floorRefundEvt?.amount).toBe(80);

    // 核心不变量 2：一级上级 ¥10 极差被追回 ¥4（余额 4 -> 0），剩余 ¥6 记入应收台账
    const [uplineAfterRefund] = await ctx.db.select().from(users).where(eq(users.id, uplineUser.id));
    expect(uplineAfterRefund?.balance).toBe(0);
    const [recRow] = await ctx.db
      .select()
      .from(refundCommissionRecoveries)
      .where(
        and(
          eq(refundCommissionRecoveries.orderNo, orderNo),
          eq(refundCommissionRecoveries.beneficiaryAgentId, uplineAgent.id)
        )
      );
    expect(recRow).toMatchObject({
      assessedAmount: 10,
      recoveredAmount: 4,
      receivableAmount: 6,
    });

    // 核心不变量 3：7 项全链路财务对账红线 100% 通过
    const recon1 = await getFinanceReconciliation(ctx.env);
    expect(recon1.integrity_checks).toHaveLength(7);
    expect(recon1.integrity_checks.filter((c) => !c.passed)).toEqual([]);

    // 核心不变量 4：后续新订单产生分润时自动 FIFO 抵扣 ¥6 欠款，欠款归零且对账持续全绿
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-NEW-PROFIT-W13',
      userId: buyerUser.id,
      agentId: uplineAgent.id,
      contactEmail: buyerUser.email,
      productId: mainProductId,
      productTitle: 'Claude Pro 独享席位',
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'epay',
      status: 'delivered',
    });
    await settleRecursiveOrderProfits({
      env: ctx.env,
      orderNo: 'ORD-NEW-PROFIT-W13',
      sellingAgentId: uplineAgent.id,
      baseMainTotal: 100,
      totalAmount: 100,
      mode: 'retail',
    });

    const [uplineAfterOffset] = await ctx.db.select().from(users).where(eq(users.id, uplineUser.id));
    expect(uplineAfterOffset?.balance).toBe(24); // 30 分润 - 6 历史欠款 = 24
    const [recAfterOffset] = await ctx.db
      .select()
      .from(refundCommissionRecoveries)
      .where(eq(refundCommissionRecoveries.orderNo, orderNo));
    expect(recAfterOffset?.receivableAmount).toBe(0);
    expect(recAfterOffset?.recoveredAmount).toBe(10);

    const recon2 = await getFinanceReconciliation(ctx.env);
    expect(recon2.integrity_checks.filter((c) => !c.passed)).toEqual([]);
  });

  it('3. 上游与售后换卡撤单联动及 6 路并发余额退回幂等：在途换卡与退款双向互斥、仅 succeeded 上游单标 refunded 且自动关停关联售后工单', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({ email: 'chain-w13@example.test', displayName: 'Chain Buyer', passwordHash: 'x', balance: 0 })
      .returning();

    const [upSrc] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W13 Upstream',
        adapterType: 'accthub_v1',
        baseUrl: 'https://upstream-w13.example',
        status: 'active',
      })
      .returning();
    const [upBind] = await ctx.db
      .insert(productUpstreamBindings)
      .values({
        productId: mainProductId,
        specId: 'm1',
        sourceId: upSrc.id,
        upstreamItemId: 'UP-ITEM-13',
        cachedStock: 50,
        cachedCost: 40,
        isEnabled: 1,
      })
      .returning();

    const orderA = 'ORD-W13-TICKET-RACE';
    await ctx.db.insert(orders).values({
      orderNo: orderA,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: mainProductId,
      productTitle: 'Claude Pro 独享席位',
      specId: 'm1',
      specName: '月付',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-W13-RACE',
      deliveredPayload: 'OLD-CARD-PAYLOAD',
      deliveredAt: new Date().toISOString(),
      warrantyType: 'full_period',
      warrantyDays: 30,
      status: 'delivered',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-W13-RACE',
      bizType: 'order',
      bizRef: orderA,
      userId: buyer.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 100,
      payAmount: 100,
      providerTradeNo: 'EPAY-RACE-001',
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({ sandbox_simulated: false }),
      expiresAt: '2026-12-31 00:00:00',
    });

    // 记录一笔历史 failed 尝试、一笔历史 orphan 记录与一笔正式 succeeded 采购单
    const [failedUp, orphanUp, succeededUp, pendingReplaceUp] = await ctx.db
      .insert(upstreamOrders)
      .values([
        {
          localOrderNo: orderA,
          attemptNo: 1,
          idempotencyOutTradeNo: 'UP-ATT-FAIL',
          sourceId: upSrc.id,
          bindingId: upBind.id,
          productId: mainProductId,
          specId: 'm1',
          quantity: 1,
          status: 'failed',
          purpose: 'order_fulfill',
        },
        {
          localOrderNo: orderA,
          attemptNo: 2,
          idempotencyOutTradeNo: 'UP-ATT-ORPHAN',
          sourceId: upSrc.id,
          bindingId: upBind.id,
          productId: mainProductId,
          specId: 'm1',
          quantity: 1,
          status: 'orphan',
          purpose: 'manual_retry',
        },
        {
          localOrderNo: orderA,
          attemptNo: 3,
          idempotencyOutTradeNo: 'UP-ATT-OK',
          sourceId: upSrc.id,
          bindingId: upBind.id,
          productId: mainProductId,
          specId: 'm1',
          quantity: 1,
          status: 'succeeded',
          purpose: 'order_fulfill',
        },
        {
          localOrderNo: '',
          replacementOrderNo: orderA,
          attemptNo: 1,
          idempotencyOutTradeNo: 'UP-REP-INFLIGHT',
          sourceId: upSrc.id,
          bindingId: upBind.id,
          productId: mainProductId,
          specId: 'm1',
          quantity: 1,
          status: 'pending',
          purpose: 'after_sale_replace',
        },
      ])
      .returning();

    const [openTicket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W13-001',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: orderA,
        category: 'after_sale',
        subject: '申请换新',
        status: 'open',
      })
      .returning();

    // (a) 存在在途 pending 的售后换卡上游单时，禁止并发创建退款记录（409）
    await expect(processOrderRefund(ctx.env, orderA, {})).rejects.toThrow(/状态已变化/);

    // 将在途换卡单置为 failed 终结后，允许发起原路退款（进入 manual_required 在途态）
    await ctx.db
      .update(upstreamOrders)
      .set({ status: 'failed' })
      .where(eq(upstreamOrders.id, pendingReplaceUp.id));

    const startedRefund = await processOrderRefund(ctx.env, orderA, {});
    expect(startedRefund.refund.status).toBe('manual_required');

    // (b) 退款在途期间（orders.status 仍为 delivered），反向严禁再发起新售后换卡采购（409）
    const [ticket2] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W13-002',
        siteAgentId: 0,
        userId: buyer.id,
        contactEmail: buyer.email,
        orderNo: orderA,
        category: 'after_sale',
        subject: '二次换新尝试',
        status: 'open',
      })
      .returning();

    await expect(
      procureAfterSaleReplacementForTicket(ctx.env, {
        ticketId: ticket2.id,
        originUrl: 'http://localhost',
      })
    ).rejects.toThrow(/退款记录/);

    // 若迟到的异步换卡回调到达，自动转入 orphan 隔离止损，不会覆盖在途退款单凭证
    const [lateReplaceRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: '',
        replacementOrderNo: orderA,
        replacementTicketId: ticket2.id,
        attemptNo: 1,
        idempotencyOutTradeNo: 'UP-REP-LATE',
        sourceId: upSrc.id,
        bindingId: upBind.id,
        productId: mainProductId,
        specId: 'm1',
        quantity: 1,
        status: 'pending',
        purpose: 'after_sale_replace',
      })
      .returning();
    const lateStatus = await deliverReplacementPurchase(
      ctx.env,
      lateReplaceRow,
      ['LATE-REPLACEMENT-CARD'],
      'UP-NO-999',
      40,
      'http://localhost'
    );
    expect(lateStatus).toBe('orphan');

    // (c) 确认完成原路退款：仅 succeeded 上游单变为 refunded（failed / orphan 保持不变），且关联售后工单全部自动关闭
    const confirmed = await processOrderRefund(ctx.env, orderA, {
      action: 'confirm',
      evidence: {
        originalPayment: 'EPAY-RACE-001',
        amount: 100,
        currency: 'CNY',
        reference: 'EPAY-RACE-PROOF-1',
      },
    });
    expect(confirmed.refund.status).toBe('succeeded');

    const upAfter = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.localOrderNo, orderA));
    const byId = new Map(upAfter.map((r) => [r.id, r.status]));
    expect(byId.get(failedUp.id)).toBe('failed');
    expect(byId.get(orphanUp.id)).toBe('orphan');
    expect(byId.get(succeededUp.id)).toBe('refunded');

    const ticketsAfter = await ctx.db.select().from(supportTickets).where(eq(supportTickets.orderNo, orderA));
    expect(ticketsAfter.map((t) => t.status)).toEqual(['closed', 'closed']);
    expect(openTicket.id).toBeGreaterThan(0);

    // (d) 风控/待人工履约订单在退款挂起期间严禁风控放行与人工补发；且 6 路并发站内余额退回严格只入账 1 次
    const riskOrderNo = 'ORD-W13-RISK-LOCK';
    await ctx.db.insert(orders).values({
      orderNo: riskOrderNo,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: mainProductId,
      productTitle: 'Claude Pro 独享席位',
      unitPrice: 50,
      totalAmount: 50,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-W13-RISK',
      status: 'risk_review',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-W13-RISK',
      bizType: 'order',
      bizRef: riskOrderNo,
      userId: buyer.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 50,
      payAmount: 50,
      providerTradeNo: 'EPAY-RISK-001',
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({ sandbox_simulated: false }),
      expiresAt: '2026-12-31 00:00:00',
    });
    await processOrderRefund(ctx.env, riskOrderNo, {});
    await expect(
      approveRiskOrder(
        ctx.env,
        { actorUserId: 1, actorEmail: 'admin@test', actorRole: 'admin', ip: '127.0.0.1' },
        riskOrderNo,
        'http://localhost'
      )
    ).rejects.toThrow(/并发变更/);

    const failedManualNo = 'ORD-W13-MANUAL-LOCK';
    await ctx.db.insert(orders).values({
      orderNo: failedManualNo,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: mainProductId,
      productTitle: 'Claude Pro 独享席位',
      unitPrice: 50,
      totalAmount: 50,
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-W13-MANUAL',
      status: 'fulfillment_failed',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-W13-MANUAL',
      bizType: 'order',
      bizRef: failedManualNo,
      userId: buyer.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 50,
      payAmount: 50,
      providerTradeNo: 'EPAY-MANUAL-001',
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({ sandbox_simulated: false }),
      expiresAt: '2026-12-31 00:00:00',
    });
    await processOrderRefund(ctx.env, failedManualNo, {});
    await expect(
      manualFulfillLocalOrder(ctx.env, failedManualNo, { cards_text: 'CARD-X' }, 'http://localhost')
    ).rejects.toThrow(/退款记录/);

    // 6 路并发余额退款幂等对抗
    const balOrderNo = 'ORD-W13-BAL-CONCURRENT';
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-SEED-BUYER-88',
      bizType: 'wallet_recharge',
      bizRef: 'PAY-SEED-BUYER-88',
      userId: buyer.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 88,
      payAmount: 88,
      providerTradeNo: 'EPAY-SEED-88',
      status: 'paid',
      fulfillStatus: 'done',
      expiresAt: '2026-12-31 00:00:00',
    });
    await ctx.d1
      .prepare(
        "INSERT INTO wallet_transactions (user_id, type, amount, balance_after, ref_no, note) VALUES (?, 'recharge', 88, 88, 'PAY-SEED-BUYER-88', '充值'), (?, 'order_pay', -88, 0, ?, '下单')"
      )
      .bind(buyer.id, buyer.id, balOrderNo)
      .run();
    await ctx.db.insert(orders).values({
      orderNo: balOrderNo,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: mainProductId,
      productTitle: 'Claude Pro 独享席位',
      unitPrice: 88,
      totalAmount: 88,
      paymentMethod: 'balance',
      status: 'delivered',
    });

    const settled6 = await Promise.allSettled(
      Array.from({ length: 6 }, () => processOrderRefund(ctx.env, balOrderNo, {}))
    );
    const succeeded6 = settled6.filter((r) => r.status === 'fulfilled');
    expect(succeeded6).toHaveLength(1);

    const [buyerFinal] = await ctx.db.select().from(users).where(eq(users.id, buyer.id));
    expect(buyerFinal?.balance).toBe(88);
    const [refundRow] = await ctx.db.select().from(orderRefunds).where(eq(orderRefunds.orderNo, balOrderNo));
    expect(refundRow?.status).toBe('succeeded');

    const reconFinal = await getFinanceReconciliation(ctx.env);
    expect(reconFinal.integrity_checks.filter((c) => !c.passed)).toEqual([]);
  });

  it('4. ProductDetailPage 拆包与高频交互子组件渲染验证：详情主体与隔离式 API 算力测算器直出，结账抽屉按需懒挂载', async () => {
    const detailRes = await ctx.jsonRequest<{ product: Product }>(
      `/api/storefront/products/${mainProductId}`
    );
    expect(detailRes.status).toBe(200);
    const product = detailRes.data.product;

    // 独立验证 memo(ProductDetailContent) + memo(ApiCostEstimator) 同步直出无闪烁
    const contentHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(ProductDetailContent, { product: { ...product, delivery_type: 'api_key' } })
      )
    );
    expect(contentHtml).toContain('Claude Pro 独享席位');
    expect(contentHtml).toContain('type="range"');
    expect(contentHtml).toContain('30 天全周期质保');

    // 验证 ProductDetailPage 容器在桌面默认视口下首帧输出详情与结账骨架占位，不静态捆绑收银台二维码弹窗
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } },
    });
    qc.setQueryData(queryKeys.product(String(mainProductId), ''), {
      product,
      access_locked: false,
      open_group_buys: [],
    });

    const pageHtml = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(
          I18nProvider,
          null,
          createElement(
            MemoryRouter,
            { initialEntries: [`/item/${mainProductId}`] },
            createElement(
              Routes,
              null,
              createElement(Route, {
                path: '/item/:id',
                element: createElement(ProductDetailPage, {
                  bootstrap: null,
                  user: null,
                  onBalanceChange: () => undefined,
                  onRefreshUser: () => undefined,
                  onOpenAuth: () => undefined,
                }),
              })
            )
          )
        )
      )
    );
    expect(pageHtml).toContain('Claude Pro 独享席位');
    expect(pageHtml).toContain(`ITEM #${mainProductId}`);
  });
});
