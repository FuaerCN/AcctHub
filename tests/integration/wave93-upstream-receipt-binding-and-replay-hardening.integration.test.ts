import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { translateApiErrorMessage } from '../../shared/constants/error-codes';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orders,
  outboundWebhooks,
  productCards,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import {
  computeResellerHmacHex,
  resetResellerNonceCacheForTest,
} from '../../worker/domains/reseller/reseller.service';
import {
  getUpstreamOrdersLedger,
  manualFulfillLocalOrder,
  retryLocalOrderProcurement,
} from '../../worker/domains/upstream/upstream.ops.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import {
  computeWebhookHmacHex,
  dispatchBusinessWebhookEvent,
  resetInboundWebhookReplayCacheForTest,
} from '../../worker/domains/webhooks/webhooks.service';
import {
  outboundWebhookSecretScope,
  readDeliveryPayload,
  sealDeliveryPayload,
  sealScopedVaultCredential,
} from '../../worker/infra/credential-storage';
import { encryptSecret, sha256Hex } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 93：B2B 跨 Isolate 签名防重放、上游回执绑定防跨尝试串单、零成本补发归属清理与多件 Webhook 回填完整性加固', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const upstreamWhSecret = 'w93_upstream_webhook_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    resetResellerNonceCacheForTest();
    resetInboundWebhookReplayCacheForTest();
    ctx = createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w93-group', name: 'Wave93 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w93-cat', name: 'Wave93 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w93-prod',
        title: 'Wave93 Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'cards',
        deliveryType: 'auto',
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'Wave93 Live Supplier',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w93.example.test/api/catalog',
        orderUrl: 'https://supplier-w93.example.test/api/order',
        queryOrderUrl: 'https://supplier-w93.example.test/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w93_api_key'),
        apiSecretEnc: await encryptSecret(ctx.env, 'w93_api_secret'),
        webhookSecretEnc: await encryptSecret(ctx.env, upstreamWhSecret),
        status: 'active',
        cachedBalance: 5000,
      })
      .returning({ id: upstreamSources.id });
    sourceId = src.id;

    const [binding] = await ctx.db
      .insert(productUpstreamBindings)
      .values({
        productId,
        specId: 'default',
        sourceId,
        upstreamItemId: 'SUP-ITEM-W93',
        upstreamSpecId: 'default',
        fulfillmentMode: 'local_first',
        routingStrategy: 'priority',
        priority: 1,
        cachedCost: 40,
        cachedStock: 50,
        isEnabled: 1,
      })
      .returning({ id: productUpstreamBindings.id });
    bindingId = binding.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W93-1] B2B 批采 HMAC 签名鉴权：非白名单 IP 拒绝不抢烧 Nonce，且清空 Isolate 内存后 D1 仍阻断重放双扣', async () => {
    await ctx.db.insert(productCards).values([
      { productId, specId: 'default', cardContent: 'W93-B2B-CARD-101', status: 'available' },
      { productId, specId: 'default', cardContent: 'W93-B2B-CARD-102', status: 'available' },
    ]);

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w93_tier',
        name: 'Wave93 代理',
        levelRank: 2,
        minRecharge: 100,
        discountRate: 0.7,
      })
      .returning();

    const [user] = await ctx.db
      .insert(users)
      .values({
        email: 'w93-reseller@example.test',
        passwordHash: 'hash',
        displayName: 'W93Reseller',
        balance: 500,
        totalRecharged: 500,
        status: 'active',
      })
      .returning();

    const resellerApiKey = 'rk_live_w93_hmac_secret_key_2026';
    await ctx.db.insert(agents).values({
      userId: user.id,
      slug: 'w93-b2b',
      brandName: 'W93 B2B Store',
      tierId: tier.id,
      status: 'active',
      apiKey: '',
      apiKeyHash: await sha256Hex(resellerApiKey),
      apiKeyEnc: await encryptSecret(ctx.env, resellerApiKey),
      apiIpWhitelist: '203.0.113.10',
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = 'nonce_w93_cross_isolate_0001';
    const rawBody = JSON.stringify({
      product_id: productId,
      spec_id: 'default',
      quantity: 1,
    });
    const sig = await computeResellerHmacHex({
      apiKey: resellerApiKey,
      timestamp: ts,
      nonce,
      method: 'POST',
      pathWithQuery: '/api/v1/reseller/order',
      rawBody,
    });

    // 1. 非白名单 IP 重放/抢跑被 403 拦截，且不得提前烧毁合法 Nonce
    const blockedIpRes = await ctx.jsonRequest('/api/v1/reseller/order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '198.51.100.88',
        'X-Reseller-Agent': 'w93-b2b',
        'X-Reseller-Timestamp': ts,
        'X-Reseller-Nonce': nonce,
        'X-Reseller-Signature': `sha256=${sig}`,
      },
      body: rawBody,
    });
    expect(blockedIpRes.status).toBe(403);

    // 2. 白名单 IP 携带同一合法签名请求正常出卡扣费（500 - 70 = 430）
    const okRes = await ctx.jsonRequest<{ ok: boolean; cards: string[]; remaining_balance: number }>(
      '/api/v1/reseller/order',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'CF-Connecting-IP': '203.0.113.10',
          'X-Reseller-Agent': 'w93-b2b',
          'X-Reseller-Timestamp': ts,
          'X-Reseller-Nonce': nonce,
          'X-Reseller-Signature': `sha256=${sig}`,
        },
        body: rawBody,
      }
    );
    expect(okRes.status).toBe(200);
    expect(okRes.data.cards).toEqual(['W93-B2B-CARD-101']);

    // 3. 清空 Isolate 内存 Nonce 缓存（模拟请求落到全新 Worker Isolate），D1 持久化槽位仍必须 401 阻断重放双扣
    resetResellerNonceCacheForTest();
    const crossIsolateReplay = await ctx.jsonRequest('/api/v1/reseller/order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': '203.0.113.10',
        'X-Reseller-Agent': 'w93-b2b',
        'X-Reseller-Timestamp': ts,
        'X-Reseller-Nonce': nonce,
        'X-Reseller-Signature': `sha256=${sig}`,
      },
      body: rawBody,
    });
    expect(crossIsolateReplay.status).toBe(401);

    const [userAfter] = await ctx.db.select().from(users).where(eq(users.id, user.id));
    expect(userAfter?.balance).toBe(430);
  });

  it('[W93-2] 上游异步 Webhook：拦截请求头 Nonce 伪造/复用，且旧尝试失败回执重放绝不误杀同源新重试尝试', async () => {
    const orderNo = 'ORD-W93-RETRY-ISO';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave93 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      contactEmail: 'w93-buyer@example.test',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'pending',
    });

    const [attempt1] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId,
        sourceName: 'Wave93 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W93',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamOrderNo: '',
        upstreamCost: 40,
        status: 'timeout_unknown',
        purpose: 'order_fulfill',
      })
      .returning();

    const ts = String(Math.floor(Date.now() / 1000));

    // 2a. 正文 nonce 与 X-Webhook-Nonce 不一致 -> 401 拒绝
    const mismatchPayload = {
      out_trade_no: orderNo,
      status: 'failed',
      msg: 'upstream stock out',
      timestamp: ts,
      nonce: 'nonce-body-a',
    };
    const mismatchSig = await signUpstreamParams('hmac_sha256', mismatchPayload, upstreamWhSecret);
    const mismatchRes = await ctx.jsonRequest(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'X-Webhook-Nonce': 'nonce-header-b' },
      body: JSON.stringify({ ...mismatchPayload, sign: mismatchSig }),
    });
    expect(mismatchRes.status).toBe(401);

    // 2b. 无正文 nonce 的报文被擅自附加未签名 X-Webhook-Nonce -> 401 拒绝
    const noNoncePayload = {
      out_trade_no: orderNo,
      status: 'failed',
      timestamp: ts,
    };
    const noNonceSig = await signUpstreamParams('hmac_sha256', noNoncePayload, upstreamWhSecret);
    const unsignedHeaderNonceRes = await ctx.jsonRequest(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'X-Webhook-Nonce': 'injected-unsigned-nonce' },
      body: JSON.stringify({ ...noNoncePayload, sign: noNonceSig }),
    });
    expect(unsignedHeaderNonceRes.status).toBe(401);

    // 2c. 供应商首次发送仅带裸 localOrderNo 的合法失败回执 -> 尝试 #1 置为 failed，订单转 fulfillment_failed
    const failPayload1 = {
      out_trade_no: orderNo,
      status: 'failed',
      msg: 'temporary channel failure',
      timestamp: ts,
      nonce: 'w93-supplier-nonce-001',
    };
    const failSig1 = await signUpstreamParams('hmac_sha256', failPayload1, upstreamWhSecret);
    const failBody1 = JSON.stringify({ ...failPayload1, sign: failSig1 });
    const firstFailWh = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: failBody1,
    });
    expect(firstFailWh.status).toBe(200);
    expect(firstFailWh.data.status).toBe('failed');

    // 2d. 管理员在同源发起重试 -> 创建尝试 #2（pending），订单恢复为 upstream_pending
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 202, status: 'pending', msg: 'accepted' }), {
        status: 202,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const retryRes = await retryLocalOrderProcurement(ctx.env, orderNo, sourceId, 'https://accthub.test');
    expect(retryRes.status).toBe('upstream_pending');

    // 2e. 供应商重传/攻击者重放尝试 #1 的同一失败签名报文 -> 锁定在尝试 #1 幂等返回，不会误杀在途尝试 #2
    const replayFailWh = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: failBody1,
    });
    expect(replayFailWh.status).toBe(200);
    expect(replayFailWh.data.status).toBe('failed');

    const allAttempts = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, orderNo));
    const a1 = allAttempts.find((r) => r.id === attempt1.id);
    const a2 = allAttempts.find((r) => r.attemptNo === 2);
    expect(a1?.status).toBe('failed');
    expect(a2?.status).toBe('pending');
    const [orderMid] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(orderMid?.status).toBe('upstream_pending');

    // 2f. 复用同一 Nonce (w93-supplier-nonce-001) 签署不同报文 -> 409 拦截
    const reusedNoncePayload = {
      out_trade_no: `${orderNo}-A2`,
      status: 'failed',
      msg: 'forged with reused nonce',
      timestamp: ts,
      nonce: 'w93-supplier-nonce-001',
    };
    const reusedNonceSig = await signUpstreamParams('hmac_sha256', reusedNoncePayload, upstreamWhSecret);
    const reusedNonceRes = await ctx.jsonRequest(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify({ ...reusedNoncePayload, sign: reusedNonceSig }),
    });
    expect(reusedNonceRes.status).toBe(409);

    // 2g. 尝试 #2 正常签名出卡回调顺利完结交付
    const okPayload2 = {
      out_trade_no: `${orderNo}-A2`,
      trade_no: 'UP-W93-A2-OK',
      status: 'succeeded',
      cards: ['W93-FINAL-REAL-CARD-888'],
      cost: 38,
      timestamp: ts,
      nonce: 'w93-supplier-nonce-002',
    };
    const okSig2 = await signUpstreamParams('hmac_sha256', okPayload2, upstreamWhSecret);
    const okWh2 = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify({ ...okPayload2, sign: okSig2 }),
    });
    expect(okWh2.status).toBe(200);
    expect(okWh2.data.status).toBe('delivered');
  });

  it('[W93-3] 异常单人工零成本补发精准清零历史失败采购成本与旧货源单号，消除利润大盘虚增成本', async () => {
    const orderNo = 'ORD-W93-MANUAL-ZERO';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave93 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      contactEmail: 'w93-manual@example.test',
      status: 'fulfillment_failed',
      fulfillmentSource: 'upstream',
      upstreamSourceId: sourceId,
      upstreamOrderNo: 'UP-STALE-FAILED-NO-77',
      upstreamCostTotal: 45,
      upstreamStatus: 'failed',
      upstreamError: 'supplier rejected',
    });

    const res = await manualFulfillLocalOrder(
      ctx.env,
      orderNo,
      {
        cards_text: 'W93-LOCAL-BACKUP-CARD-001',
        upstream_cost: 0,
        upstream_order_no: '',
      },
      'https://accthub.test'
    );
    expect(res.ok).toBe(true);

    const [updated] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(updated?.status).toBe('delivered');
    expect(updated?.upstreamSourceId).toBeNull();
    expect(updated?.upstreamOrderNo).toBe('');
    expect(updated?.upstreamCostTotal).toBe(0);

    const ledger = await getUpstreamOrdersLedger(ctx.env);
    expect(ledger.profit_summary.gross_revenue).toBe(120);
    expect(ledger.profit_summary.total_upstream_cost).toBe(0);
    expect(ledger.profit_summary.net_profit).toBe(120);
  });

  it('[W93-4] 多件卡密订单入站 fulfill-callback 与出站 order.delivered 同步覆写严格拦截缺件与重复行填充', async () => {
    const whSecret = 'w93_business_wh_secret_999';
    const [hook] = await ctx.db
      .insert(outboundWebhooks)
      .values({
        ownerAgentId: 0,
        name: 'W93 Provisioner Hook',
        url: 'https://provisioner-w93.example.test/hook',
        secretEnc: await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), whSecret),
        eventsJson: JSON.stringify(['order.delivered']),
        enabled: 1,
        allowFulfillOverride: 1,
      })
      .returning();

    // 4a. 入站 fulfill-callback：3 件订单发送 1 行或 3 行重复凭证均 400 拒绝并释放重放槽位，修复为 3 条不同凭证后同一 Delivery-Id 成功交付
    const inboundOrderNo = 'ORD-W93-MULTI-INBOUND';
    await ctx.db.insert(orders).values({
      orderNo: inboundOrderNo,
      publicOrderNo: inboundOrderNo,
      productId,
      productTitle: 'Wave93 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 3,
      unitPrice: 100,
      totalAmount: 300,
      contactEmail: 'w93-multi@example.test',
      status: 'fulfillment_failed',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'failed',
    });

    const ts = String(Math.floor(Date.now() / 1000));
    const deliveryId = 'w93-deliv-multi-slot-1';

    const shortBody = JSON.stringify({
      order_no: inboundOrderNo,
      delivered_payload: 'W93-ONLY-ONE-CARD',
    });
    const shortRes = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${await computeWebhookHmacHex(whSecret, ts, shortBody)}`,
        'X-AcctHub-Delivery-Id': deliveryId,
      },
      body: shortBody,
    });
    expect(shortRes.status).toBe(400);

    const dupBody = JSON.stringify({
      order_no: inboundOrderNo,
      delivered_payload: 'W93-DUP-KEY\nW93-DUP-KEY\nW93-DUP-KEY',
    });
    const dupRes = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${await computeWebhookHmacHex(whSecret, ts, dupBody)}`,
        'X-AcctHub-Delivery-Id': deliveryId,
      },
      body: dupBody,
    });
    expect(dupRes.status).toBe(400);

    const validBody = JSON.stringify({
      order_no: inboundOrderNo,
      delivered_payload: 'W93-MULTI-K1\nW93-MULTI-K2\nW93-MULTI-K3',
    });
    const validRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      '/api/webhooks/fulfill-callback',
      {
        method: 'POST',
        headers: {
          'X-AcctHub-Timestamp': ts,
          'X-AcctHub-Signature': `sha256=${await computeWebhookHmacHex(whSecret, ts, validBody)}`,
          'X-AcctHub-Delivery-Id': deliveryId,
        },
        body: validBody,
      }
    );
    expect(validRes.status).toBe(200);
    expect(validRes.data.status).toBe('delivered');

    // 4b. 出站 order.delivered 同步覆写：2 件已交付订单面对外部返回重复行或单行残缺凭证时拒绝覆盖原有效卡密并记录 lastError
    const outboundOrderNo = 'ORD-W93-MULTI-OUTBOUND';
    const originalCards = 'W93-ORIG-CARD-A\nW93-ORIG-CARD-B';
    await ctx.db.insert(orders).values({
      orderNo: outboundOrderNo,
      publicOrderNo: outboundOrderNo,
      productId,
      productTitle: 'Wave93 Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 100,
      totalAmount: 200,
      contactEmail: 'w93-out@example.test',
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(ctx.env, outboundOrderNo, originalCards),
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({ delivered_payload: 'W93-BAD-DUP\nW93-BAD-DUP' }, { status: 200 })
    );
    const outRes = await dispatchBusinessWebhookEvent(ctx.env, 'order.delivered', {
      order_no: outboundOrderNo,
      quantity: 2,
    });
    expect(outRes.deliveredPayloadOverride).toBeUndefined();

    const [ordAfterOut] = await ctx.db.select().from(orders).where(eq(orders.orderNo, outboundOrderNo));
    expect(await readDeliveryPayload(ctx.env, outboundOrderNo, ordAfterOut?.deliveredPayload || '')).toBe(
      originalCards
    );
    const [hookAfter] = await ctx.db.select().from(outboundWebhooks).where(eq(outboundWebhooks.id, hook.id));
    expect(hookAfter?.lastError).toContain('出站回填凭证数量或唯一性不足');

    // 4c. 回调/回填错误消息在 5 语种均精准本地化
    const w93Errors = [
      '回调请求头 Nonce 与正文 Nonce 不一致（疑似防重放绕过拦截）',
      '检测到上游回调 Nonce 被复用于不同签名报文，已拦截重放',
      '上游回调签名回执已绑定其他采购尝试，已拦截跨尝试重放串单',
      'Webhook 回填凭证数量或唯一性不足订单购买件数（需至少 3 条不同凭证）',
    ];
    for (const msg of w93Errors) {
      for (const locale of ['zh-TW', 'en', 'ja', 'ko'] as const) {
        const tr = translateApiErrorMessage(msg, undefined, locale, 400);
        expect(tr).not.toBe(msg);
        if (locale === 'en') {
          expect(/[\u4e00-\u9fff]/.test(tr)).toBe(false);
        }
      }
    }
  });
});
