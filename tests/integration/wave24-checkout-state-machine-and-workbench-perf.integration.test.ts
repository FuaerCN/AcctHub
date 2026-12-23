import { eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { shouldNotifyCashierPaid } from '../../src/components/AsyncCashierModal';
import {
  hasSettledPostPayOrderHandoff,
  isOrderAwaitingDelivery,
  resolvePaymentPollInterval,
} from '../../src/queries/payment.queries';
import type { OrderRecord, PaymentIntentInfo } from '../../src/types';
import {
  agentTiers,
  categories,
  categoryGroups,
  orders,
  paymentIntents,
  paymentPlugins,
  productCards,
  products,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { signEpayParams } from '../../worker/domains/payment/payment.gateway';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 24：结账幂等哈希防篡改、异步收银台交接态轮询收敛与总控/分站工作台分页补款闭环', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function assertAllSevenFinanceChecksPass(appCtx: TestAppContext) {
    const recon = await getFinanceReconciliation(appCtx.env, '30');
    expect(recon.integrity_checks).toHaveLength(7);
    for (const check of recon.integrity_checks) {
      expect(check.passed, `${check.key}: ${check.detail}`).toBe(true);
      expect(check.count, `${check.key} count`).toBe(0);
    }
  }

  async function creditUserWalletForTest(
    appCtx: TestAppContext,
    userId: number,
    addAmount: number,
    refNo: string
  ): Promise<number> {
    const [cur] = await appCtx.db.select().from(users).where(eq(users.id, userId));
    const nextBalance = Number(((cur?.balance ?? 0) + addAmount).toFixed(2));
    await appCtx.db.update(users).set({ balance: nextBalance }).where(eq(users.id, userId));
    await appCtx.db.insert(walletTransactions).values({
      userId,
      type: 'recharge',
      amount: addAmount,
      balanceAfter: nextBalance,
      refNo,
      note: '测试钱包增资',
    });
    return nextBalance;
  }

  function makeProof(tag: string) {
    const hex = tag.padEnd(64, 'a').slice(0, 64);
    return {
      idempotency_key: `ord_w24_${tag}`,
      checkout_secret: hex,
    };
  }

  it('1. 结账幂等载荷哈希严格覆盖 group_buy_mode / selected_card_id / access_code，同键篡改报 409 且合法重放返回实时余额与商品质保兜底', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();

    await ctx.jsonRequest('/api/admin/payment-plugins/epay', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://main-pay.example.com',
          pid: '1001',
          key: 'w24_main_epay_secret',
          pay_type: 'alipay',
        },
      }),
    });

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w24-grp', name: 'Wave24 分组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w24-cat', name: 'Wave24 分类', sortOrder: 1 })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'w24-selectable-group-prod',
        title: 'Wave24 自选与拼团双模商品',
        basePrice: 60,
        costPrice: 20,
        stockMode: 'cards',
        deliveryType: 'auto',
        warrantyType: 'days',
        warrantyDays: 30,
        warrantySummary: '30 天全周期质保',
        accessPassword: 'VIP24',
        allowCardSelection: 1,
        cardSelectFee: 4,
        groupBuyEnabled: 1,
        groupBuySize: 3,
        groupBuyPrice: 42,
        groupBuyHours: 24,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 60 }]),
        isActive: 1,
      })
      .returning();

    const [cardA, cardB] = await ctx.db
      .insert(productCards)
      .values([
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: 'W24-CARD-A01',
          publicLabel: '靓号 #A01',
          status: 'available',
        },
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: 'W24-CARD-B02',
          publicLabel: '靓号 #B02',
          status: 'available',
        },
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: 'W24-CARD-C03',
          publicLabel: '靓号 #C03',
          status: 'available',
        },
      ])
      .returning();

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w24-idem@example.com', password: 'Password123!' }),
    });
    const buyerAuth = { Authorization: `Bearer ${reg.data.token}` };
    const buyerId = reg.data.user.id;
    const initBal = await creditUserWalletForTest(ctx, buyerId, 150, 'W24-INIT-TOPUP-1');
    expect(initBal).toBe(200);

    const proof = makeProof('abc12345');
    const created = await ctx.jsonRequest<{
      order: { order_no: string; status: string; warranty: { warranty_type: string; warranty_days: number } };
      balance: number;
    }>('/api/orders', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w24-idem@example.com',
        payment_method: 'balance',
        selected_card_id: cardA.id,
        access_code: 'VIP24',
        ...proof,
      }),
    });
    expect(created.status).toBe(200);
    expect(created.data.order.status).toBe('delivered');
    expect(created.data.balance).toBe(136);

    // 模拟历史订单快照未存 warrantyType，同时用户产生另一笔充值使余额由 136 变为 186
    await ctx.db
      .update(orders)
      .set({ warrantyType: '', warrantyDays: 0, warrantySummary: '' })
      .where(eq(orders.idempotencyKey, proof.idempotency_key));
    await creditUserWalletForTest(ctx, buyerId, 50, 'W24-INIT-TOPUP-2');

    // 同幂等键但篡改 selected_card_id -> 409 拦截
    const tamperCard = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w24-idem@example.com',
        payment_method: 'balance',
        selected_card_id: cardB.id,
        access_code: 'VIP24',
        ...proof,
      }),
    });
    expect(tamperCard.status).toBe(409);

    // 同幂等键但篡改 group_buy_mode -> 409 拦截
    const tamperGroup = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w24-idem@example.com',
        payment_method: 'balance',
        group_buy_mode: 'start',
        access_code: 'VIP24',
        ...proof,
      }),
    });
    expect(tamperGroup.status).toBe(409);

    // 原参数精确幂等重放 -> 200 返回最新余额 186 与回退自商品表的 30 天质保元数据
    const replay = await ctx.jsonRequest<{
      idempotent_replay: boolean;
      balance: number;
      order: { order_no: string; warranty: { warranty_type: string; warranty_days: number } };
    }>('/api/orders', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w24-idem@example.com',
        payment_method: 'balance',
        selected_card_id: cardA.id,
        access_code: 'VIP24',
        ...proof,
      }),
    });
    expect(replay.status).toBe(200);
    expect(replay.data.idempotent_replay).toBe(true);
    expect(replay.data.balance).toBe(186);
    expect(replay.data.order.warranty.warranty_type).toBe('days');
    expect(replay.data.order.warranty.warranty_days).toBe(30);

    await assertAllSevenFinanceChecksPass(ctx);
  });

  it('2. 异步收银台支付拼团待满员单(grouping)与人工代充单(paid)在履约交接完成后立即停止 3s 轮询并补齐质保快照', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();

    const appCtx = ctx;
    const MAIN_EPAY_KEY = 'w24_async_main_epay_secret_key';
    await appCtx.db.insert(paymentPlugins).values({
      id: 'epay',
      name: '易支付聚合收银台',
      description: 'MD5 签名异步回调',
      enabled: 0,
      configJson: '{}',
    });
    await appCtx.jsonRequest('/api/admin/payment-plugins/epay', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://main-pay.example.com',
          pid: '1001',
          key: MAIN_EPAY_KEY,
          pay_type: 'alipay',
        },
      }),
    });
    const fireMainEpayWebhook = async (intentNo: string, amountStr: string, tradeNo: string) => {
      const baseParams: Record<string, string> = {
        pid: '1001',
        trade_no: tradeNo,
        out_trade_no: intentNo,
        type: 'alipay',
        name: 'Order',
        money: amountStr,
        trade_status: 'TRADE_SUCCESS',
      };
      const sign = signEpayParams(baseParams, MAIN_EPAY_KEY);
      const qs = new URLSearchParams({ ...baseParams, sign, sign_type: 'MD5' }).toString();
      return appCtx.request(`/api/payments/webhook/epay?${qs}`);
    };

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w24-async-grp', name: 'Wave24 异步组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w24-async-cat', name: 'Wave24 异步类', sortOrder: 1 })
      .returning();

    const [groupProd, manualProd] = await ctx.db
      .insert(products)
      .values([
        {
          categoryId: cat.id,
          ownerAgentId: 0,
          slug: 'w24-async-group',
          title: 'Wave24 异步拼团商品',
          basePrice: 80,
          costPrice: 20,
          stockMode: 'cards',
          deliveryType: 'auto',
          warrantyType: 'first_login',
          warrantyDays: 24,
          warrantySummary: '首登 24 小时包换',
          groupBuyEnabled: 1,
          groupBuySize: 2,
          groupBuyPrice: 50,
          groupBuyHours: 12,
          specsJson: JSON.stringify([{ id: 'g1', name: '双人团', price: 80 }]),
          isActive: 1,
        },
        {
          categoryId: cat.id,
          ownerAgentId: 0,
          slug: 'w24-async-manual',
          title: 'Wave24 人工代充商品',
          basePrice: 45,
          costPrice: 15,
          stockMode: 'manual_stock',
          manualStock: 10,
          deliveryType: 'manual',
          warrantyType: 'days',
          warrantyDays: 15,
          specsJson: JSON.stringify([{ id: 'm1', name: '代充月卡', price: 45 }]),
          isActive: 1,
        },
      ])
      .returning();

    await ctx.db.insert(productCards).values([
      {
        ownerAgentId: 0,
        productId: groupProd.id,
        specId: 'g1',
        cardContent: 'GB-CARD-1',
        status: 'available',
      },
      {
        ownerAgentId: 0,
        productId: groupProd.id,
        specId: 'g1',
        cardContent: 'GB-CARD-2',
        status: 'available',
      },
    ]);

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w24-cashier@example.com', password: 'Password123!' }),
    });
    const buyerAuth = { Authorization: `Bearer ${reg.data.token}` };

    // 异步支付发起拼团（2 人团第 1 人付款 -> order.status = 'grouping', fulfill_status = 'done'）
    const gbCreate = await ctx.jsonRequest<{
      order: { order_no: string };
      payment_intent: PaymentIntentInfo;
    }>('/api/orders', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        product_id: groupProd.id,
        spec_id: 'g1',
        quantity: 1,
        contact_email: 'w24-cashier@example.com',
        payment_method: 'epay',
        group_buy_mode: 'start',
      }),
    });
    expect(gbCreate.status, JSON.stringify(gbCreate.data)).toBe(200);
    const gbIntentNo = gbCreate.data.payment_intent.intent_no;

    // 抹空订单行质保快照，验证支付单状态轮询自动回退关联商品表 first_login 24h
    await ctx.db
      .update(orders)
      .set({ warrantyType: '', warrantyDays: 0, warrantySummary: '' })
      .where(eq(orders.paymentIntentNo, gbIntentNo));

    const gbSim = await fireMainEpayWebhook(gbIntentNo, '50.00', 'W24-MAIN-GB-TRADE-1');
    expect(gbSim.status).toBe(200);

    const gbPoll = await ctx.jsonRequest<{
      intent: PaymentIntentInfo;
      order: OrderRecord;
      balance?: number;
    }>(`/api/payments/intents/${gbIntentNo}`, { headers: buyerAuth });
    expect(gbPoll.status).toBe(200);
    expect(gbPoll.data.intent.status).toBe('paid');
    expect(gbPoll.data.intent.fulfill_status).toBe('done');
    expect(gbPoll.data.order.status).toBe('grouping');
    expect(gbPoll.data.order.warranty?.warranty_type).toBe('first_login');
    expect(gbPoll.data.order.warranty?.warranty_days).toBe(24);
    expect(hasSettledPostPayOrderHandoff(gbPoll.data.intent, gbPoll.data.order)).toBe(true);
    expect(isOrderAwaitingDelivery(gbPoll.data.intent, gbPoll.data.order)).toBe(false);
    expect(resolvePaymentPollInterval('success', gbPoll.data)).toBe(false);
    expect(shouldNotifyCashierPaid(gbPoll.data.intent, gbPoll.data, null)).toBe(true);

    // 异步支付人工代充商品（付款完成 -> order.status = 'paid', fulfill_status = 'done'）
    const manualCreate = await ctx.jsonRequest<{
      payment_intent: PaymentIntentInfo;
    }>('/api/orders', {
      method: 'POST',
      headers: buyerAuth,
      body: JSON.stringify({
        product_id: manualProd.id,
        spec_id: 'm1',
        quantity: 1,
        contact_email: 'w24-cashier@example.com',
        payment_method: 'epay',
      }),
    });
    expect(manualCreate.status).toBe(200);
    const manualIntentNo = manualCreate.data.payment_intent.intent_no;

    const manualSim = await fireMainEpayWebhook(manualIntentNo, '45.00', 'W24-MAIN-MANUAL-TRADE-1');
    expect(manualSim.status).toBe(200);

    const manualPoll = await ctx.jsonRequest<{
      intent: PaymentIntentInfo;
      order: OrderRecord;
    }>(`/api/payments/intents/${manualIntentNo}`, { headers: buyerAuth });
    expect(manualPoll.status).toBe(200);
    expect(manualPoll.data.intent.fulfill_status).toBe('done');
    expect(manualPoll.data.order.status).toBe('paid');
    expect(resolvePaymentPollInterval('success', manualPoll.data)).toBe(false);
    expect(shouldNotifyCashierPaid(manualPoll.data.intent, manualPoll.data, null)).toBe(true);

    await assertAllSevenFinanceChecksPass(ctx);
  });

  it('3. 分站直收余额不足挂起 awaiting_agent_funding 时收银台优雅完结，支持总控/分站服务端分页检索与站长充值后一键补扣发卡', async () => {
    ctx = createTestApp();
    const adminAuth = await ctx.adminHeaders();
    const AGENT_EPAY_KEY = 'w24_agent_direct_epay_key_888';

    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_private_products_global: true, saas_allow_own_payment_global: true }),
    });

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w24-dc-grp', name: 'Wave24 直收组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w24-dc-cat', name: 'Wave24 直收类', sortOrder: 1 })
      .returning();

    const [platProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w24-plat-resale',
        title: 'Wave24 平台代销直收商品',
        basePrice: 100,
        costPrice: 30,
        stockMode: 'cards',
        deliveryType: 'auto',
        specsJson: JSON.stringify([{ id: 'm', name: '月卡', price: 100 }]),
        isActive: 1,
      })
      .returning();

    await ctx.db.insert(productCards).values([
      {
        ownerAgentId: 0,
        productId: platProd.id,
        specId: 'm',
        cardContent: 'W24-DC-CARD-1',
        status: 'available',
      },
      {
        ownerAgentId: 0,
        productId: platProd.id,
        specId: 'm',
        cardContent: 'W24-DC-CARD-2',
        status: 'available',
      },
      {
        ownerAgentId: 0,
        productId: platProd.id,
        specId: 'm',
        cardContent: 'W24-DC-CARD-3',
        status: 'available',
      },
    ]);

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w24_partner',
        name: 'Wave24 合伙人',
        levelRank: 2,
        minRecharge: 100,
        discountRate: 0.7,
        allowPrivateProducts: 1,
        allowOwnPayment: 1,
      })
      .returning();

    const ownerReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'w24-store-owner@example.com', password: 'Password123!' }),
    });
    const agentToken = ownerReg.data.token;
    const agentUserId = ownerReg.data.user.id;
    await creditUserWalletForTest(ctx, agentUserId, 60, 'W24-AGENT-OPEN-TOPUP');

    const open = await ctx.jsonRequest<{ agent: { id: number; slug: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ target_tier_id: tier.id, payment_method: 'balance' }),
    });
    const agentId = open.data.agent.id;
    const agentSlug = open.data.agent.slug;
    const origin = `http://${agentSlug}.localhost`;

    await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/epay`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://agent-pay.example.com',
          pid: '2024',
          key: AGENT_EPAY_KEY,
          pay_type: 'alipay',
        },
      }),
    });

    // 站长开户扣 ¥100 后仅剩 ¥10（不足 ¥70 拿货底价）；创建 6 笔分站直收订单验证挂起、收银台收敛与服务端分页
    for (let i = 1; i <= 6; i++) {
      const orderNo = `AH-W24-DC-00${i}`;
      const intentNo = `PAY-W24-DC-00${i}`;
      const viewToken = `vt_w24_dc_token_00${i}`;
      await ctx.db.insert(orders).values({
        orderNo,
        publicOrderNo: `AHQ-W24-DC-00${i}`,
        agentId,
        tenantSlug: agentSlug,
        contactEmail: `dc-buyer-${i}@example.com`,
        productId: platProd.id,
        productOwnerAgentId: 0,
        settlementMode: 'tenant_direct_collect',
        productTitle: 'Wave24 平台代销直收商品',
        specId: 'm',
        specName: '月卡',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        status: 'pending_payment',
        paymentMethod: 'epay',
        paymentIntentNo: intentNo,
      });
      await ctx.db.insert(paymentIntents).values({
        intentNo,
        bizType: 'order',
        bizRef: orderNo,
        siteAgentId: agentId,
        paymentOwnerAgentId: agentId,
        settlementMode: 'tenant_direct_collect',
        provider: 'epay',
        currency: 'CNY',
        amountCny: 100,
        payAmount: 100,
        status: 'pending',
        fulfillStatus: 'pending',
        payloadJson: JSON.stringify({
          view_token: viewToken,
          fulfillment: {
            specId: 'm',
            stockMode: 'cards',
            deliveryType: 'auto',
            upstreamOnly: false,
            mainUnitPrice: 100,
          },
        }),
        expiresAt: sql`datetime('now', '+20 minutes')`,
      });

      const baseParams: Record<string, string> = {
        pid: '2024',
        trade_no: `W24-TRADE-00${i}`,
        out_trade_no: intentNo,
        type: 'alipay',
        name: 'Order',
        money: '100.00',
        trade_status: 'TRADE_SUCCESS',
      };
      const sign = signEpayParams(baseParams, AGENT_EPAY_KEY);
      const qs = new URLSearchParams({ ...baseParams, sign, sign_type: 'MD5' }).toString();
      const cbRes = await ctx.request(`${origin}/api/payments/webhook/epay?${qs}`);
      expect(cbRes.status).toBe(200);

      if (i === 1) {
        const poll = await ctx.jsonRequest<{ intent: PaymentIntentInfo; order: OrderRecord }>(
          `${origin}/api/payments/intents/${intentNo}`,
          { headers: { 'X-Intent-Token': viewToken } }
        );
        expect(poll.status).toBe(200);
        expect(poll.data.order.status).toBe('awaiting_agent_funding');
        expect(resolvePaymentPollInterval('success', poll.data)).toBe(false);
        expect(shouldNotifyCashierPaid(poll.data.intent, poll.data, null)).toBe(true);
      }
    }

    // 验证总控订单高级搜索按 awaiting_agent_funding 过滤与服务端分页（page=1/page=2, page_size=5）
    const adminPage1 = await ctx.jsonRequest<{ total: number; items: Array<{ order_no: string }> }>(
      '/api/admin/orders/search?status=awaiting_agent_funding&page=1&page_size=5',
      { headers: adminAuth }
    );
    expect(adminPage1.status).toBe(200);
    expect(adminPage1.data.total).toBe(6);
    expect(adminPage1.data.items).toHaveLength(5);

    const adminPage2 = await ctx.jsonRequest<{ total: number; items: Array<{ order_no: string }> }>(
      '/api/admin/orders/search?status=awaiting_agent_funding&page=2&page_size=5',
      { headers: adminAuth }
    );
    expect(adminPage2.status).toBe(200);
    expect(adminPage2.data.items).toHaveLength(1);

    // 验证分站工作台「本店订单」按 awaiting_agent_funding 过滤与分页查询
    const storePage1 = await ctx.jsonRequest<{
      total: number;
      items: Array<{ order_no: string; status: string }>;
    }>(`${origin}/api/agent/orders?status=awaiting_agent_funding&page=1&limit=4`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    expect(storePage1.status).toBe(200);
    expect(storePage1.data.total).toBe(6);
    expect(storePage1.data.items).toHaveLength(4);

    // 站长补充值 ¥80（余额由 ¥10 变为 ¥90），在「本店订单」点击「补扣底价并发卡」
    await creditUserWalletForTest(ctx, agentUserId, 80, 'W24-AGENT-FLOOR-TOPUP');

    const retryRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `${origin}/api/agent/orders/AH-W24-DC-001/retry-funding`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${agentToken}` },
      }
    );
    expect(retryRes.status).toBe(200);
    expect(retryRes.data.ok).toBe(true);
    expect(retryRes.data.status).toBe('delivered');

    const [agentAfter] = await ctx.db.select().from(users).where(eq(users.id, agentUserId));
    expect(agentAfter.balance).toBe(20);

    await assertAllSevenFinanceChecksPass(ctx);
  });
});
