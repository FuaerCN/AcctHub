import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentTiers,
  categories,
  categoryGroups,
  orders,
  paymentIntents,
  productCards,
  products,
  tenantPaymentPlugins,
  users,
} from '../../worker/db/schema/index';
import { signAlipayRsa2, signEpayParams } from '../../worker/domains/payment/payment.gateway';
import { runScheduledPaymentMaintenance } from '../../worker/domains/payment/payment.status.service';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Phase 4 SaaS 集成测试：分站自有收款渠道、跨租户回调防伪造与代销余额风控闭环', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };
  let categoryId: number;
  let platformProductId: number;
  let agentUserId: number;
  let agentToken: string;
  let agentId: number;
  let agentSlug: string;

  const MAIN_EPAY_KEY = 'main_platform_secret_key_999';
  const AGENT_EPAY_KEY = 'agent_own_epay_secret_key_777';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai', name: 'AI 专区', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'cloud', name: '云服务', sortOrder: 1 })
      .returning();
    categoryId = cat.id;

    // 平台代销商品：原价 ¥100，金牌代理 0.7 折拿货底价 = ¥70
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId,
        slug: 'cloud-pro',
        title: '平台代销云会员',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'month', name: '月卡', price: 100 }]),
        isActive: 1,
      })
      .returning();
    platformProductId = prod.id;
    await ctx.db.insert(productCards).values([
      {
        ownerAgentId: 0,
        productId: prod.id,
        specId: 'month',
        cardContent: 'PLAT-CLOUD-001',
        status: 'available',
      },
      {
        ownerAgentId: 0,
        productId: prod.id,
        specId: 'month',
        cardContent: 'PLAT-CLOUD-002',
        status: 'available',
      },
    ]);

    // 主站配置并启用主站易支付（使用不同商户密钥以验证防跨租户回调伪造）
    await ctx.jsonRequest('/api/admin/payment-plugins/epay', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://main-pay.example.com',
          pid: '10001',
          key: MAIN_EPAY_KEY,
          pay_type: 'alipay',
        },
      }),
    });

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'partner',
        name: '旗舰合伙人',
        levelRank: 2,
        minRecharge: 100,
        discountRate: 0.7,
        allowPrivateProducts: 1,
        allowOwnPayment: 1,
      })
      .returning();

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'pay-owner@example.com', password: 'Password123!' }),
    });
    agentToken = reg.data.token;
    agentUserId = reg.data.user.id;
    await ctx.db.update(users).set({ balance: 100 }).where(eq(users.id, agentUserId));

    const open = await ctx.jsonRequest<{ agent: { id: number; slug: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ target_tier_id: tier.id, payment_method: 'balance' }),
    });
    agentId = open.data.agent.id;
    agentSlug = open.data.agent.slug;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  function buildEpayCallbackUrl(
    origin: string,
    params: { pid: string; intentNo: string; tradeNo: string; money: string; key: string }
  ) {
    const base: Record<string, string> = {
      pid: params.pid,
      trade_no: params.tradeNo,
      out_trade_no: params.intentNo,
      type: 'alipay',
      name: 'Order',
      money: params.money,
      trade_status: 'TRADE_SUCCESS',
    };
    const sign = signEpayParams(base, params.key);
    const qs = new URLSearchParams({ ...base, sign, sign_type: 'MD5' }).toString();
    return `${origin}/api/payments/webhook/epay?${qs}`;
  }

  it('1. 权限开关严格生效、分站密钥加密入库并掩码返回、跨租户伪造回调被验签拒绝、私有商品直收零动平台钱包', async () => {
    const origin = `http://${agentSlug}.localhost`;

    // 全局开关未开 -> 403 拒绝配置自有收款
    const blocked = await ctx.jsonRequest(`${origin}/api/agent/payment-plugins`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    expect(blocked.status).toBe(403);

    // 总控开启全局私有商品 + 全局自有收款开关
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_private_products_global: true, saas_allow_own_payment_global: true }),
    });

    // 分站配置并启用自有易支付
    const savePlugin = await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/epay`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://agent-pay.example.com',
          pid: '20002',
          key: AGENT_EPAY_KEY,
          pay_type: 'alipay',
        },
      }),
    });
    expect(savePlugin.status).toBe(200);

    // 校验数据库密文存储 + GET 返回仅暴露 secrets_configured 脱敏态
    const dbRow = (
      await ctx.db.select().from(tenantPaymentPlugins).where(eq(tenantPaymentPlugins.ownerAgentId, agentId))
    )[0];
    expect(dbRow.configJson).not.toContain(AGENT_EPAY_KEY);

    const listed = await ctx.jsonRequest<{
      plugins: Array<{
        id: string;
        enabled: number;
        config_json: string;
        secrets_configured: Record<string, boolean>;
      }>;
    }>(`${origin}/api/agent/payment-plugins`, {
      headers: { Authorization: `Bearer ${agentToken}` },
    });
    const epayItem = listed.data.plugins.find((p) => p.id === 'epay');
    expect(epayItem?.enabled).toBe(1);
    expect(epayItem?.config_json).not.toContain(AGENT_EPAY_KEY);
    expect(epayItem?.secrets_configured.key).toBe(true);

    // 分站创建私有商品 + 自有卡密
    const privProd = await ctx.jsonRequest<{ id: number }>(`${origin}/api/agent/private-products`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        category_id: categoryId,
        slug: 'own-pay-priv',
        title: '自有直收私有商品',
        base_price: 88,
        specs: [{ id: 's1', name: '永久码', price: 88 }],
        is_active: true,
      }),
    });
    await ctx.jsonRequest(`${origin}/api/agent/private-products/${privProd.data.id}/cards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ spec_id: 's1', lines: 'OWN-DIRECT-KEY-888' }),
    });

    // 买家在分站用易支付下单私有商品（站长余额当前为 ¥0）
    const directBuyer = await ctx.jsonRequest<{ token: string }>(`${origin}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ email: 'direct@example.com', password: 'Password123!' }),
    });
    const orderRes = await ctx.jsonRequest<{
      requires_payment: boolean;
      order: { order_no: string; status: string };
      payment_intent: { intent_no: string; view_token: string };
    }>(`${origin}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${directBuyer.data.token}` },
      body: JSON.stringify({
        product_id: privProd.data.id,
        spec_id: 's1',
        quantity: 1,
        contact_email: 'direct@example.com',
        payment_method: 'epay',
      }),
    });
    expect(orderRes.status).toBe(200);
    expect(orderRes.data.requires_payment).toBe(true);
    const { intent_no: intentNo, view_token: viewToken } = orderRes.data.payment_intent;

    // 攻击模拟：尝试使用主站易支付密钥伪造该分站直收支付单回调 -> 必须 400 验签失败！
    const spoofUrl = buildEpayCallbackUrl(origin, {
      pid: '10001',
      intentNo,
      tradeNo: 'FAKE-MAIN-001',
      money: '88.00',
      key: MAIN_EPAY_KEY,
    });
    const spoofRes = await ctx.request(spoofUrl);
    expect(spoofRes.status).toBe(400);

    // 合法回调：使用分站自有易支付密钥 -> 200 success，直接出自有卡密且站长平台钱包余额零变动
    const okUrl = buildEpayCallbackUrl(origin, {
      pid: '20002',
      intentNo,
      tradeNo: 'AGENT-REAL-001',
      money: '88.00',
      key: AGENT_EPAY_KEY,
    });
    const okRes = await ctx.request(okUrl);
    const okText = await okRes.text();
    expect(okText).toBe('success');
    expect(okRes.status).toBe(200);

    const poll = await ctx.jsonRequest<{
      intent: { status: string };
      order: { status: string; delivered_payload: string };
    }>(`${origin}/api/payments/intents/${intentNo}`, {
      headers: { Authorization: `Bearer ${directBuyer.data.token}`, 'X-Intent-Token': viewToken },
    });
    expect(poll.data.intent.status).toBe('paid');
    expect(poll.data.order.status).toBe('delivered');
    expect(poll.data.order.delivered_payload).toBe('OWN-DIRECT-KEY-888');

    const agentAfter = (await ctx.db.select().from(users).where(eq(users.id, agentUserId)))[0];
    expect(agentAfter.balance).toBe(0);
  });

  it('2. 双轨收款硬隔离：分站自有收款严禁收取平台代销主站商品，主站商品强制走主站通道并自动分润', async () => {
    const origin = `http://${agentSlug}.localhost`;

    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_own_payment_global: true }),
    });
    await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/epay`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://agent-pay.example.com',
          pid: '20002',
          key: AGENT_EPAY_KEY,
          pay_type: 'alipay',
        },
      }),
    });

    // 买家在分站用易支付下单平台代销商品：因主站未启用易支付且双轨硬隔离禁止分站自有收款截流主站商品，必须 400 拦截
    const buyer2 = await ctx.jsonRequest<{ token: string; user: { id: number } }>(
      `${origin}/api/auth/register`,
      {
        method: 'POST',
        body: JSON.stringify({ email: 'buyer2@example.com', password: 'Password123!' }),
      }
    );
    const blockedRes = await ctx.jsonRequest<{ code: string }>(`${origin}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${buyer2.data.token}` },
      body: JSON.stringify({
        product_id: platformProductId,
        spec_id: 'month',
        quantity: 1,
        contact_email: 'buyer2@example.com',
        payment_method: 'epay',
      }),
    });
    expect(blockedRes.status).toBe(400);
    expect(blockedRes.data.code).toBe('VALIDATION_ERROR');

    // 验证主站商品走主站余额收款通道可正常成交，自动履约平台卡密并向站长发放差价分润（售价 ¥112 - 拿货底价 ¥70 = ¥42）
    await ctx.db.update(users).set({ balance: 200 }).where(eq(users.id, buyer2.data.user.id));
    await ctx.db.update(users).set({ balance: 20 }).where(eq(users.id, agentUserId));

    const orderRes = await ctx.jsonRequest<{
      order: { order_no: string; status: string; delivered_payload: string; total_amount: number };
    }>(`${origin}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${buyer2.data.token}` },
      body: JSON.stringify({
        product_id: platformProductId,
        spec_id: 'month',
        quantity: 1,
        contact_email: 'buyer2@example.com',
        payment_method: 'balance',
      }),
    });
    expect(orderRes.status).toBe(200);
    expect(orderRes.data.order.status).toBe('delivered');
    expect(orderRes.data.order.delivered_payload).toBe('PLAT-CLOUD-001');

    // 站长余额精准增加 ¥42 分润（¥20 + ¥42 = ¥62），买家余额精准扣 ¥112 剩 ¥88
    const agentBalAfter = (await ctx.db.select().from(users).where(eq(users.id, agentUserId)))[0];
    expect(agentBalAfter.balance).toBe(62);
    const buyerBalAfter = (await ctx.db.select().from(users).where(eq(users.id, buyer2.data.user.id)))[0];
    expect(buyerBalAfter.balance).toBe(88);
  });

  it('3. 分站直收 USDT-TRC20 按收款租户独立查链核销 + 直收风控转 risk_review 时暂不扣底价', async () => {
    const origin = `http://${agentSlug}.localhost`;
    const AGENT_USDT_WALLET = 'TAgentOwnTrc20WalletAddress9999999999';
    const MAIN_USDT_WALLET = 'TMainPlatformTrc20Wallet111111111111';

    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_private_products_global: true, saas_allow_own_payment_global: true }),
    });

    // 主站配置完全不同的钱包地址，验证定时核单不会误读主站钱包导致分站直收 USDT 掉单
    await ctx.jsonRequest('/api/admin/payment-plugins/usdt_trc20', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        enabled: true,
        config: {
          wallet_address: MAIN_USDT_WALLET,
          usdt_cny_rate: '7.00',
          rate_markup: '0',
          auto_fx: 'false',
        },
      }),
    });

    const saveAgentUsdt = await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/usdt_trc20`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          wallet_address: AGENT_USDT_WALLET,
          usdt_cny_rate: '7.00',
          rate_markup: '0',
          auto_fx: 'false',
        },
      }),
    });
    expect(saveAgentUsdt.status).toBe(200);

    const privProd = await ctx.jsonRequest<{ id: number }>(`${origin}/api/agent/private-products`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        category_id: categoryId,
        slug: 'usdt-priv',
        title: '分站USDT直收商品',
        base_price: 70,
        specs: [{ id: 'u1', name: '标准', price: 70 }],
        is_active: true,
      }),
    });
    await ctx.jsonRequest(`${origin}/api/agent/private-products/${privProd.data.id}/cards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ spec_id: 'u1', lines: 'AGENT-USDT-CARD-001' }),
    });

    const buyer = await ctx.jsonRequest<{ token: string }>(`${origin}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ email: 'usdt-buyer@example.com', password: 'Password123!' }),
    });
    const orderRes = await ctx.jsonRequest<{
      order: { order_no: string };
      payment_intent: { intent_no: string; pay_amount: number; qr_content: string; view_token: string };
    }>(`${origin}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${buyer.data.token}` },
      body: JSON.stringify({
        product_id: privProd.data.id,
        spec_id: 'u1',
        quantity: 1,
        contact_email: 'usdt-buyer@example.com',
        payment_method: 'usdt_trc20',
      }),
    });
    expect(orderRes.status).toBe(200);
    expect(orderRes.data.payment_intent.qr_content).toBe(AGENT_USDT_WALLET);
    const payAmt = orderRes.data.payment_intent.pay_amount;
    const expectedAtomic = String(Math.round(payAmt * 1_000_000));

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes(encodeURIComponent(AGENT_USDT_WALLET))) {
          return new Response(
            JSON.stringify({
              success: true,
              data: [
                {
                  transaction_id: 'trc20_agent_direct_tx_hash_001',
                  value: expectedAtomic,
                  block_timestamp: Date.now() + 1000,
                  to: AGENT_USDT_WALLET,
                  type: 'Transfer',
                  token_info: {
                    decimals: 6,
                    address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t',
                  },
                },
              ],
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
      })
    );

    const maint = await runScheduledPaymentMaintenance(ctx.env, origin);
    expect(maint.matchedUsdt).toBe(1);

    const poll = await ctx.jsonRequest<{
      intent: { status: string };
      order: { status: string; delivered_payload: string };
    }>(`${origin}/api/payments/intents/${orderRes.data.payment_intent.intent_no}`, {
      headers: {
        Authorization: `Bearer ${buyer.data.token}`,
        'X-Intent-Token': orderRes.data.payment_intent.view_token,
      },
    });
    expect(poll.data.intent.status).toBe('paid');
    expect(poll.data.order.status).toBe('delivered');
    expect(poll.data.order.delivered_payload).toBe('AGENT-USDT-CARD-001');

    // 验证分站直收平台代销商品命中风控 hold_delivery 转 risk_review 时，不会提前扣除站长拿货底价
    await ctx.db.update(users).set({ balance: 150 }).where(eq(users.id, agentUserId));
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '直收风控拦截验证' }),
    });
    await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/epay`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          api_url: 'https://agent-pay.example.com',
          pid: '20002',
          key: AGENT_EPAY_KEY,
          pay_type: 'alipay',
        },
      }),
    });

    const riskOrderNo = 'AH-DC-RISK-HOLD-1';
    const riskIntentNo = 'PAY-DC-RISK-HOLD-1';
    await ctx.db.insert(orders).values({
      orderNo: riskOrderNo,
      agentId,
      tenantSlug: agentSlug,
      contactEmail: 'risk-dc@example.com',
      productId: platformProductId,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: '平台代销云会员',
      specId: 'month',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      status: 'pending_payment',
      paymentMethod: 'epay',
      paymentIntentNo: riskIntentNo,
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: riskIntentNo,
      bizType: 'order',
      bizRef: riskOrderNo,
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
        fulfillment: {
          specId: 'month',
          stockMode: 'cards',
          deliveryType: 'auto',
          upstreamOnly: false,
          mainUnitPrice: 100,
        },
      }),
      expiresAt: sql`datetime('now', '+20 minutes')`,
    });

    const riskCbUrl = buildEpayCallbackUrl(origin, {
      pid: '20002',
      intentNo: riskIntentNo,
      tradeNo: 'AGENT-RISK-HOLD-001',
      money: '100.00',
      key: AGENT_EPAY_KEY,
    });
    const riskCbRes = await ctx.request(riskCbUrl);
    expect(riskCbRes.status).toBe(200);

    const [riskOrdAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, riskOrderNo));
    expect(riskOrdAfter.status).toBe('risk_review');
    // 关键断言：被风控拦住后，站长平台余额仍保持 ¥150 一分未扣
    const [agentAfterRisk] = await ctx.db.select().from(users).where(eq(users.id, agentUserId));
    expect(agentAfterRisk.balance).toBe(150);
  });

  it('4. 支付宝当面付跨租户 RSA2 验签与 app_id 严格隔离（防主站私钥伪造分站回调）', async () => {
    const origin = `http://${agentSlug}.localhost`;
    const toPem = (buf: ArrayBuffer, label: string) => {
      const bytes = new Uint8Array(buf);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const b64 = btoa(bin);
      const lines = b64.match(/.{1,64}/g)?.join('\n') || b64;
      return `-----BEGIN ${label}-----\n${lines}\n-----END ${label}-----`;
    };
    const genRsa2 = async () => {
      const kp = (await crypto.subtle.generateKey(
        {
          name: 'RSASSA-PKCS1-v1_5',
          modulusLength: 2048,
          publicExponent: new Uint8Array([1, 0, 1]),
          hash: 'SHA-256',
        },
        true,
        ['sign', 'verify']
      )) as CryptoKeyPair;
      return {
        priv: toPem(await crypto.subtle.exportKey('pkcs8', kp.privateKey), 'PRIVATE KEY'),
        pub: toPem(await crypto.subtle.exportKey('spki', kp.publicKey), 'PUBLIC KEY'),
      };
    };

    const mainKeys = await genRsa2();
    const agentKeys = await genRsa2();

    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_private_products_global: true, saas_allow_own_payment_global: true }),
    });

    await ctx.jsonRequest('/api/admin/overview', { headers: adminAuth });

    const saveMainAlipay = await ctx.jsonRequest('/api/admin/payment-plugins/alipay_f2f', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        enabled: true,
        config: {
          app_id: '2021000111111111',
          private_key: mainKeys.priv,
          alipay_public_key: mainKeys.pub,
          gateway_url: 'https://openapi.alipay.com/gateway.do',
        },
      }),
    });
    expect(saveMainAlipay.status).toBe(200);

    const saveAgentAlipay = await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/alipay_f2f`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          app_id: '2021000222222222',
          private_key: agentKeys.priv,
          alipay_public_key: agentKeys.pub,
          gateway_url: 'https://openapi.alipay.com/gateway.do',
        },
      }),
    });
    expect(saveAgentAlipay.status).toBe(200);

    const privProd = await ctx.jsonRequest<{ id: number }>(`${origin}/api/agent/private-products`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        category_id: categoryId,
        slug: 'alipay-priv',
        title: '支付宝直收私有商品',
        base_price: 66,
        specs: [{ id: 's1', name: '标准', price: 66 }],
        is_active: true,
      }),
    });
    await ctx.jsonRequest(`${origin}/api/agent/private-products/${privProd.data.id}/cards`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({ spec_id: 's1', lines: 'ALIPAY-PRIV-CARD-001' }),
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              alipay_trade_precreate_response: {
                code: '10000',
                msg: 'Success',
                qr_code: 'https://qr.alipay.com/bax_tenant_001',
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          )
      )
    );

    const buyer = await ctx.jsonRequest<{ token: string }>(`${origin}/api/auth/register`, {
      method: 'POST',
      body: JSON.stringify({ email: 'alipay-buyer@example.com', password: 'Password123!' }),
    });
    const orderRes = await ctx.jsonRequest<{
      payment_intent: { intent_no: string; qr_content: string; view_token: string };
    }>(`${origin}/api/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${buyer.data.token}` },
      body: JSON.stringify({
        product_id: privProd.data.id,
        spec_id: 's1',
        quantity: 1,
        contact_email: 'alipay-buyer@example.com',
        payment_method: 'alipay_f2f',
      }),
    });
    expect(orderRes.status).toBe(200);
    expect(orderRes.data.payment_intent.qr_content).toBe('https://qr.alipay.com/bax_tenant_001');
    const { intent_no: intentNo, view_token: viewToken } = orderRes.data.payment_intent;

    const buildCallbackBody = async (appId: string, privKey: string, tradeNo: string) => {
      const base: Record<string, string> = {
        app_id: appId,
        out_trade_no: intentNo,
        trade_no: tradeNo,
        trade_status: 'TRADE_SUCCESS',
        total_amount: '66.00',
        sign_type: 'RSA2',
      };
      const { sign_type: _omit, ...toSign } = base;
      base.sign = await signAlipayRsa2(toSign, privKey);
      return new URLSearchParams(base).toString();
    };

    // 攻击 1：主站私钥签发伪造回调 -> 400 failure
    const spoofByMainKey = await ctx.request(`${origin}/api/payments/webhook/alipay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: await buildCallbackBody('2021000222222222', mainKeys.priv, 'ALIPAY-SPOOF-1'),
    });
    expect(spoofByMainKey.status).toBe(400);
    expect(await spoofByMainKey.text()).toBe('failure');

    // 攻击 2：分站私钥但 app_id 错配为主站 app_id -> 400 failure
    const spoofByAppId = await ctx.request(`${origin}/api/payments/webhook/alipay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: await buildCallbackBody('2021000111111111', agentKeys.priv, 'ALIPAY-SPOOF-2'),
    });
    expect(spoofByAppId.status).toBe(400);
    expect(await spoofByAppId.text()).toBe('failure');

    // 合法回调：分站私钥 + 分站 app_id -> 200 success，正常交付，站长余额为 0
    const okRes = await ctx.request(`${origin}/api/payments/webhook/alipay`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: await buildCallbackBody('2021000222222222', agentKeys.priv, 'ALIPAY-REAL-001'),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe('success');

    const poll = await ctx.jsonRequest<{
      intent: { status: string };
      order: { status: string; delivered_payload: string };
    }>(`${origin}/api/payments/intents/${intentNo}`, {
      headers: { Authorization: `Bearer ${buyer.data.token}`, 'X-Intent-Token': viewToken },
    });
    expect(poll.data.intent.status).toBe('paid');
    expect(poll.data.order.status).toBe('delivered');
    expect(poll.data.order.delivered_payload).toBe('ALIPAY-PRIV-CARD-001');
    expect((await ctx.db.select().from(users).where(eq(users.id, agentUserId)))[0].balance).toBe(0);
  });

  it('5. 分站 USDT-TRC20 2h 宽限期补单 + 主站 BEP20/ERC20 确认数/原子精度核单与撞窗/txHash 防重', async () => {
    const origin = `http://${agentSlug}.localhost`;
    const AGENT_TRC_WALLET = 'TAgentGraceTrc20Wallet8888888888888';
    const MAIN_BEP_WALLET = '0x1111111111111111111111111111111111111111';
    const MAIN_ERC_WALLET = '0x2222222222222222222222222222222222222222';

    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ saas_allow_private_products_global: true, saas_allow_own_payment_global: true }),
    });

    await ctx.jsonRequest(`${origin}/api/agent/payment-plugins/usdt_trc20`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${agentToken}` },
      body: JSON.stringify({
        enabled: true,
        config: {
          wallet_address: AGENT_TRC_WALLET,
          usdt_cny_rate: '7.00',
          rate_markup: '0',
          auto_fx: 'false',
        },
      }),
    });

    await ctx.jsonRequest('/api/admin/overview', { headers: adminAuth });

    for (const [pluginId, wallet] of [
      ['usdt_bep20', MAIN_BEP_WALLET],
      ['usdt_erc20', MAIN_ERC_WALLET],
    ] as const) {
      const saveMainUsdt = await ctx.jsonRequest(`/api/admin/payment-plugins/${pluginId}`, {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({
          enabled: true,
          config: { wallet_address: wallet, usdt_cny_rate: '7.00', rate_markup: '0', auto_fx: 'false' },
        }),
      });
      expect(saveMainUsdt.status).toBe(200);
    }

    const nowSec = Math.floor(Date.now() / 1000);
    const createdSql = new Date(Date.now() - 3 * 3600_000).toISOString().replace('T', ' ').slice(0, 19);
    const expiredGraceSql = new Date(Date.now() - 3600_000).toISOString().replace('T', ' ').slice(0, 19);
    const futureSql = new Date(Date.now() + 1800_000).toISOString().replace('T', ' ').slice(0, 19);

    // 1) 分站直收 TRC20：处于 expired 但在 2h 宽限窗内的压线迟到订单（私有商品）
    const [privTrcProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: agentId,
        categoryId,
        slug: 'trc-grace-priv',
        title: '分站私有TRC宽限测试',
        basePrice: 70,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'month', name: '月卡', price: 70 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values({
      ownerAgentId: agentId,
      productId: privTrcProd.id,
      specId: 'month',
      cardContent: 'TRC-GRACE-CARD-1',
      status: 'available',
    });
    const trcOrderNo = 'AH-TRC-GRACE-1';
    const trcIntentNo = 'PAY-TRC-GRACE-1';
    await ctx.db.insert(orders).values({
      orderNo: trcOrderNo,
      agentId,
      tenantSlug: agentSlug,
      contactEmail: 'trc-grace@example.com',
      productId: privTrcProd.id,
      productOwnerAgentId: agentId,
      settlementMode: 'tenant_direct_collect',
      productTitle: '私有测试',
      specId: 'month',
      quantity: 1,
      unitPrice: 70,
      totalAmount: 70,
      status: 'expired',
      paymentMethod: 'usdt_trc20',
      paymentIntentNo: trcIntentNo,
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: trcIntentNo,
      bizType: 'order',
      bizRef: trcOrderNo,
      siteAgentId: agentId,
      paymentOwnerAgentId: agentId,
      settlementMode: 'tenant_direct_collect',
      provider: 'usdt_trc20',
      currency: 'USDT',
      amountCny: 70,
      payAmount: 10.0123,
      qrContent: AGENT_TRC_WALLET,
      status: 'expired',
      fulfillStatus: 'none',
      payloadJson: JSON.stringify({
        fulfillment: { specId: 'month', stockMode: 'cards', deliveryType: 'auto' },
      }),
      createdAt: createdSql,
      expiresAt: expiredGraceSql,
    });

    // 2) 主站 BEP20 单（10.0456 -> 100456 * 10^14）+ 主站 ERC20 单（10.0789 -> 100789 * 10^2）
    // 3) 主站 BEP20 两笔同金额撞窗单（12.1111）：确认因 candidates=2 跳过不误核
    for (const row of [
      {
        orderNo: 'AH-BEP-OK',
        intentNo: 'PAY-BEP-OK',
        provider: 'usdt_bep20',
        payAmount: 10.0456,
        qr: MAIN_BEP_WALLET,
      },
      {
        orderNo: 'AH-ERC-OK',
        intentNo: 'PAY-ERC-OK',
        provider: 'usdt_erc20',
        payAmount: 10.0789,
        qr: MAIN_ERC_WALLET,
      },
      {
        orderNo: 'AH-BEP-DUP-1',
        intentNo: 'PAY-BEP-DUP-1',
        provider: 'usdt_bep20',
        payAmount: 12.1111,
        qr: MAIN_BEP_WALLET,
        status: 'expired' as const,
        expiresAt: expiredGraceSql,
      },
      {
        orderNo: 'AH-BEP-DUP-2',
        intentNo: 'PAY-BEP-DUP-2',
        provider: 'usdt_bep20',
        payAmount: 12.1111,
        qr: MAIN_BEP_WALLET,
        status: 'pending' as const,
        expiresAt: futureSql,
      },
    ]) {
      await ctx.db.insert(orders).values({
        orderNo: row.orderNo,
        contactEmail: `${row.orderNo.toLowerCase()}@example.com`,
        productId: platformProductId,
        productOwnerAgentId: 0,
        settlementMode: 'platform_collect',
        productTitle: '平台代销云会员',
        specId: 'month',
        quantity: 1,
        unitPrice: 70,
        totalAmount: 70,
        status: 'pending_payment',
        paymentMethod: row.provider,
        paymentIntentNo: row.intentNo,
      });
      await ctx.db.insert(paymentIntents).values({
        intentNo: row.intentNo,
        bizType: 'order',
        bizRef: row.orderNo,
        siteAgentId: 0,
        paymentOwnerAgentId: 0,
        settlementMode: 'platform_collect',
        provider: row.provider,
        currency: 'USDT',
        amountCny: 70,
        payAmount: row.payAmount,
        qrContent: row.qr,
        status: row.status ?? 'pending',
        fulfillStatus: row.status === 'expired' ? 'none' : 'pending',
        payloadJson: JSON.stringify({
          fulfillment: { specId: 'month', stockMode: 'cards', deliveryType: 'auto', mainUnitPrice: 100 },
        }),
        createdAt: createdSql,
        expiresAt: row.expiresAt ?? futureSql,
      });
    }

    // 额外测试 confirmations < 3（仅 2 确认）的 BEP20 忽略转账，以及 confirmations >= 3 的有效转账
    const lowConfOrderNo = 'AH-BEP-LOWCONF';
    const lowConfIntentNo = 'PAY-BEP-LOWCONF';
    await ctx.db.insert(orders).values({
      orderNo: lowConfOrderNo,
      contactEmail: 'lowconf@example.com',
      productId: platformProductId,
      productOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      productTitle: '平台代销云会员',
      specId: 'month',
      quantity: 1,
      unitPrice: 70,
      totalAmount: 70,
      status: 'pending_payment',
      paymentMethod: 'usdt_bep20',
      paymentIntentNo: lowConfIntentNo,
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: lowConfIntentNo,
      bizType: 'order',
      bizRef: lowConfOrderNo,
      siteAgentId: 0,
      paymentOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      provider: 'usdt_bep20',
      currency: 'USDT',
      amountCny: 70,
      payAmount: 13.2222,
      qrContent: MAIN_BEP_WALLET,
      status: 'pending',
      fulfillStatus: 'pending',
      payloadJson: JSON.stringify({
        fulfillment: { specId: 'month', stockMode: 'cards', deliveryType: 'auto', mainUnitPrice: 100 },
      }),
      createdAt: createdSql,
      expiresAt: futureSql,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes(encodeURIComponent(AGENT_TRC_WALLET))) {
          return new Response(
            JSON.stringify({
              success: true,
              data: [
                {
                  transaction_id: 'trc20_grace_tx_hash_001',
                  value: String(100123n * 100n),
                  block_timestamp: Date.now() - 1800_000,
                  to: AGENT_TRC_WALLET,
                  type: 'Transfer',
                  token_info: { decimals: 6, address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t' },
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('chainid=56')) {
          return new Response(
            JSON.stringify({
              status: '1',
              message: 'OK',
              result: [
                {
                  hash: '0xbep20_low_conf_tx',
                  to: MAIN_BEP_WALLET,
                  value: (132222n * 10n ** 14n).toString(),
                  timeStamp: String(nowSec - 120),
                  tokenDecimal: '18',
                  contractAddress: '0x55d398326f99059ff775485246999027b3197955',
                  confirmations: '2',
                },
                {
                  hash: '0xbep20_valid_tx_001',
                  to: MAIN_BEP_WALLET,
                  value: (100456n * 10n ** 14n).toString(),
                  timeStamp: String(nowSec - 120),
                  tokenDecimal: '18',
                  contractAddress: '0x55d398326f99059ff775485246999027b3197955',
                  confirmations: '3',
                },
                {
                  hash: '0xbep20_dup_collision_tx',
                  to: MAIN_BEP_WALLET,
                  value: (121111n * 10n ** 14n).toString(),
                  timeStamp: String(nowSec - 120),
                  tokenDecimal: '18',
                  contractAddress: '0x55d398326f99059ff775485246999027b3197955',
                  confirmations: '5',
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.includes('chainid=1')) {
          return new Response(
            JSON.stringify({
              status: '1',
              message: 'OK',
              result: [
                {
                  hash: '0xerc20_valid_tx_001',
                  to: MAIN_ERC_WALLET,
                  value: (100789n * 100n).toString(),
                  timeStamp: String(nowSec - 120),
                  tokenDecimal: '6',
                  contractAddress: '0xdac17f958d2ee523a2206206994597c13d831ec7',
                  confirmations: '6',
                },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ success: true, data: [] }), { status: 200 });
      })
    );

    const run1 = await runScheduledPaymentMaintenance(ctx.env, 'http://localhost');
    expect(run1.matchedUsdt).toBe(3);

    // 宽限窗 TRC20、BEP20、ERC20 全部核销交付
    expect(
      (await ctx.db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, trcIntentNo)))[0].status
    ).toBe('paid');
    expect(
      (await ctx.db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, 'PAY-BEP-OK')))[0].status
    ).toBe('paid');
    expect(
      (await ctx.db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, 'PAY-ERC-OK')))[0].status
    ).toBe('paid');

    // 低于 3 确认与撞窗多候选均保持未核销不会误核
    expect(
      (await ctx.db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, lowConfIntentNo)))[0]
        .status
    ).toBe('pending');
    expect(
      (await ctx.db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, 'PAY-BEP-DUP-1')))[0]
        .status
    ).toBe('expired');
    expect(
      (await ctx.db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, 'PAY-BEP-DUP-2')))[0]
        .status
    ).toBe('pending');

    // 重跑维护：已使用的 txHash 不重用，再新增一张同金额待支付单也不会被旧 txHash 误核
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PAY-BEP-REPLAY-TX',
      bizType: 'order',
      bizRef: 'AH-BEP-REPLAY',
      siteAgentId: 0,
      paymentOwnerAgentId: 0,
      settlementMode: 'platform_collect',
      provider: 'usdt_bep20',
      currency: 'USDT',
      amountCny: 70,
      payAmount: 10.0456,
      qrContent: MAIN_BEP_WALLET,
      status: 'pending',
      fulfillStatus: 'pending',
      payloadJson: '{}',
      createdAt: createdSql,
      expiresAt: futureSql,
    });
    const run2 = await runScheduledPaymentMaintenance(ctx.env, 'http://localhost');
    expect(run2.matchedUsdt).toBe(0);
    expect(
      (await ctx.db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, 'PAY-BEP-REPLAY-TX')))[0]
        .status
    ).toBe('pending');
  });
});
