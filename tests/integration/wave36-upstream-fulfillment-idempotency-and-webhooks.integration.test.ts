import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  outboundWebhooks,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { pollSingleUpstreamOrder } from '../../worker/domains/upstream/upstream.fulfillment.service';
import { manualFulfillLocalOrder } from '../../worker/domains/upstream/upstream.ops.service';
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
import { encryptSecret } from '../../worker/infra/crypto';
import type { AppError } from '../../worker/infra/errors';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 36：入站 Webhook 跨 Isolate 持久化防重放、出站同步覆写事件白名单、上游回执双向单号校验与人工补发件数唯一性收口', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  const upstreamWebhookSecret = 'w36_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    resetInboundWebhookReplayCacheForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w36-group', name: 'Wave36 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w36-cat', name: 'Wave36 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w36-upstream-prod',
        title: 'Wave36 Upstream Product',
        basePrice: 50,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 50 }]),
        isActive: 1,
        stockMode: 'auto_cards',
        deliveryType: 'card',
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W36 Real Supplier',
        adapterType: 'generic_json',
        baseUrl: 'https://supplier-w36.example.com/api',
        orderUrl: 'https://supplier-w36.example.com/api/order',
        queryOrderUrl: 'https://supplier-w36.example.com/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w36_api_key'),
        webhookSecretEnc: await encryptSecret(ctx.env, upstreamWebhookSecret),
        status: 'active',
        cachedBalance: 1000,
      })
      .returning({ id: upstreamSources.id });
    sourceId = src.id;

    await ctx.db.insert(productUpstreamBindings).values({
      productId,
      specId: 'default',
      sourceId,
      upstreamItemId: 'ITEM-W36',
      upstreamSpecId: 'SPEC-W36',
      fulfillmentMode: 'upstream_only',
      routingStrategy: 'priority',
      priority: 1,
      cachedCost: 20,
      cachedStock: 50,
      isEnabled: 1,
      circuitBrokenReason: '',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('入站 /api/webhooks/fulfill-callback 即使 Isolate 内存缓存清空仍应通过 D1 持久化槽位阻断跨 Isolate 重放，且非终态失败应释放槽位', async () => {
    const whSecret = 'w36_fulfill_cb_secret_2026';
    await ctx.db.insert(outboundWebhooks).values({
      ownerAgentId: 0,
      name: 'W36 Fulfill Hook',
      url: 'https://fulfill-w36.example.com/hook',
      secretEnc: await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), whSecret),
      eventsJson: JSON.stringify(['order.paid']),
      enabled: 1,
      allowFulfillOverride: 1,
    });

    const orderA = 'W36-ORD-CB-A';
    const orderB = 'W36-ORD-CB-B';
    await ctx.db.insert(orders).values([
      {
        orderNo: orderA,
        productOwnerAgentId: 0,
        contactEmail: 'buyer-a@example.com',
        productId,
        productTitle: 'Wave36 Upstream Product',
        specId: 'default',
        specName: '默认规格',
        quantity: 1,
        unitPrice: 50,
        totalAmount: 50,
        status: 'pending',
        channel: 'web',
      },
      {
        orderNo: orderB,
        productOwnerAgentId: 0,
        contactEmail: 'buyer-b@example.com',
        productId,
        productTitle: 'Wave36 Upstream Product',
        specId: 'default',
        specName: '默认规格',
        quantity: 1,
        unitPrice: 50,
        totalAmount: 50,
        status: 'upstream_pending',
        channel: 'web',
      },
    ]);

    const ts = String(Math.floor(Date.now() / 1000));
    const deliveryId = 'dlv-w36-cross-isolate-001';
    const bodyA = JSON.stringify({ order_no: orderA, delivered_payload: 'REAL-W36-KEY-A001' });
    const sigA = await computeWebhookHmacHex(whSecret, ts, bodyA);

    // 1. 订单尚在 pending 时回调失败，必须同时释放内存与 D1 重放槽位
    const earlyRes = await ctx.request('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${sigA}`,
        'X-AcctHub-Delivery-Id': deliveryId,
      },
      body: bodyA,
    });
    expect(earlyRes.status).toBe(409);

    // 2. 订单推进至 upstream_pending 后，同一 deliveryId 重试应成功交付
    await ctx.db.update(orders).set({ status: 'upstream_pending' }).where(eq(orders.orderNo, orderA));
    const okRes = await ctx.request('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${sigA}`,
        'X-AcctHub-Delivery-Id': deliveryId,
      },
      body: bodyA,
    });
    expect(okRes.status).toBe(200);

    // 3. 模拟请求落到全新 Cloudflare Worker Isolate（清空本地内存 Map）后重放相同 deliveryId，D1 必须拦截为 409
    resetInboundWebhookReplayCacheForTest();
    const bodyB = JSON.stringify({ order_no: orderB, delivered_payload: 'REAL-W36-KEY-B002' });
    const sigB = await computeWebhookHmacHex(whSecret, ts, bodyB);
    const crossIsolateReplay = await ctx.request('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${sigB}`,
        'X-AcctHub-Delivery-Id': deliveryId,
      },
      body: bodyB,
    });
    expect(crossIsolateReplay.status).toBe(409);
    const replayErr = (await crossIsolateReplay.json()) as { error?: string };
    expect(replayErr.error).toContain('重放');

    const [rowB] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderB));
    expect(rowB.status).toBe('upstream_pending');
  });

  it('出站 Webhook 同步 delivered_payload 覆写仅限履约事件（order.delivered），非履约事件不得篡改已交付凭证', async () => {
    const whSecret = 'w36_outbound_override_secret';
    await ctx.db.insert(outboundWebhooks).values({
      ownerAgentId: 0,
      name: 'W36 Multi-Event Hook',
      url: 'https://events-w36.example.com/hook',
      secretEnc: await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), whSecret),
      eventsJson: JSON.stringify(['order.created', 'order.delivered', 'order.refunded']),
      enabled: 1,
      allowFulfillOverride: 1,
    });

    const orderNo = 'W36-ORD-OUTBOUND-1';
    const originalPayload = 'ORIGINAL-DELIVERED-CRED-777';
    await ctx.db.insert(orders).values({
      orderNo,
      productOwnerAgentId: 0,
      contactEmail: 'buyer-out@example.com',
      productId,
      productTitle: 'Wave36 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'delivered',
      deliveredPayload: await sealDeliveryPayload(ctx.env, orderNo, originalPayload),
      channel: 'web',
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ delivered_payload: 'HIJACKED-CRED-999' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );

    const createdRes = await dispatchBusinessWebhookEvent(ctx.env, 'order.created', {
      order_no: orderNo,
    });
    expect(createdRes.deliveredPayloadOverride).toBeUndefined();

    const refundRes = await dispatchBusinessWebhookEvent(ctx.env, 'order.refunded', {
      order_no: orderNo,
    });
    expect(refundRes.deliveredPayloadOverride).toBeUndefined();

    const [afterNonFulfill] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(await readDeliveryPayload(ctx.env, orderNo, afterNonFulfill.deliveredPayload)).toBe(
      originalPayload
    );

    // 履约事件 order.delivered 仍可正常执行同步覆写
    const deliverRes = await dispatchBusinessWebhookEvent(ctx.env, 'order.delivered', {
      order_no: orderNo,
    });
    expect(deliverRes.deliveredPayloadOverride).toBe('HIJACKED-CRED-999');
  });

  it('上游异步回执存在 out_trade_no 与 trade_no 交叉错配时应返回 409 拦截，且非终态/部分回执与轮询应持久化已发现的 upstream_order_no', async () => {
    const orderNo = 'W36-ORD-UP-1';
    const outTradeNo = `${orderNo}-A1`;
    await ctx.db.insert(orders).values({
      orderNo,
      productOwnerAgentId: 0,
      contactEmail: 'buyer-up@example.com',
      productId,
      productTitle: 'Wave36 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'upstream_pending',
      channel: 'web',
    });

    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: outTradeNo,
        sourceId,
        sourceName: 'W36 Real Supplier',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-W36',
        quantity: 2,
        upstreamCost: 40,
        upstreamOrderNo: '',
        status: 'timeout_unknown',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    // 1. 收到仅含 1/2 张卡密的部分回执并携带上游单号 -> 保持 pending，但必须落库 upstream_order_no
    const partialBody: Record<string, unknown> = {
      out_trade_no: outTradeNo,
      trade_no: 'UP-W36-DISCOVERED-101',
      status: 'delivered',
      cards: ['REAL-W36-PARTIAL-1'],
      timestamp: Math.floor(Date.now() / 1000),
    };
    partialBody.sign = await signUpstreamParams('hmac_sha256', partialBody, upstreamWebhookSecret);

    const partialRes = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(partialBody),
    });
    expect(partialRes.status).toBe(200);
    expect(partialRes.data.status).toBe('pending');

    const [afterPartial] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, upOrder.id));
    expect(afterPartial.upstreamOrderNo).toBe('UP-W36-DISCOVERED-101');

    // 2. 反向单号错配：携带错误的 out_trade_no 但命中 trade_no 兜底 -> 必须 409 拦截，严禁错配交付
    const mismatchBody: Record<string, unknown> = {
      out_trade_no: 'W36-OTHER-ORDER-A1',
      trade_no: 'UP-W36-DISCOVERED-101',
      status: 'delivered',
      cards: ['REAL-W36-WRONG-1', 'REAL-W36-WRONG-2'],
      timestamp: Math.floor(Date.now() / 1000),
    };
    mismatchBody.sign = await signUpstreamParams('hmac_sha256', mismatchBody, upstreamWebhookSecret);

    const mismatchRes = await ctx.jsonRequest<{ error?: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(mismatchBody),
    });
    expect(mismatchRes.status).toBe(409);
    expect(mismatchRes.data.error).toContain('商户单号');

    // 3. 主动查单返回 pending 但首次带回 trade_no 时，也应落库持久化
    const orderNo2 = 'W36-ORD-UP-2';
    await ctx.db.insert(orders).values({
      orderNo: orderNo2,
      productOwnerAgentId: 0,
      contactEmail: 'buyer-up2@example.com',
      productId,
      productTitle: 'Wave36 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'upstream_pending',
      channel: 'web',
    });
    const [upOrder2] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo2,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo2}-A1`,
        sourceId,
        sourceName: 'W36 Real Supplier',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-W36',
        quantity: 1,
        upstreamCost: 20,
        upstreamOrderNo: '',
        status: 'timeout_unknown',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    vi.spyOn(globalThis, 'fetch').mockImplementation(
      async () =>
        new Response(JSON.stringify({ status: 'processing', trade_no: 'UP-W36-POLL-202' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );

    const pollRes = await pollSingleUpstreamOrder(ctx.env, upOrder2.id, 'https://shop.example.com');
    expect(pollRes.status).toBe('pending');
    const [afterPoll] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder2.id));
    expect(afterPoll.upstreamOrderNo).toBe('UP-W36-POLL-202');
  });

  it('异常单人工补发应前置校验凭证行数与订单件数严格一致及唯一性（返回 400 而非误报 409）', async () => {
    const orderNo = 'W36-ORD-MANUAL-QTY2';
    await ctx.db.insert(orders).values({
      orderNo,
      productOwnerAgentId: 0,
      contactEmail: 'buyer-manual@example.com',
      productId,
      productTitle: 'Wave36 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'fulfillment_failed',
      channel: 'web',
    });

    // 超量 3 行 -> 400 VALIDATION_ERROR
    await expect(
      manualFulfillLocalOrder(
        ctx.env,
        orderNo,
        { cards_text: 'REAL-CARD-1\nREAL-CARD-2\nREAL-CARD-3', upstream_cost: 40 },
        'https://shop.example.com'
      )
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' } satisfies Partial<AppError>);

    // 重复行 -> 400 VALIDATION_ERROR
    await expect(
      manualFulfillLocalOrder(
        ctx.env,
        orderNo,
        { cards_text: 'REAL-CARD-DUP\nREAL-CARD-DUP', upstream_cost: 40 },
        'https://shop.example.com'
      )
    ).rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' } satisfies Partial<AppError>);

    // 2 行不同真实凭证 -> 成功交付
    const ok = await manualFulfillLocalOrder(
      ctx.env,
      orderNo,
      { cards_text: 'REAL-CARD-A101\nREAL-CARD-B202', upstream_cost: 40 },
      'https://shop.example.com'
    );
    expect(ok.ok).toBe(true);
    expect(ok.status).toBe('delivered');
    expect(ok.count).toBe(2);
  });
});
