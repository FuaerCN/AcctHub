import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { processUpstreamWebhook } from '../../worker/domains/upstream/upstream.ops.service';
import { placeUpstreamOrder } from '../../worker/domains/upstream/upstream.order.adapter';
import { queryUpstreamOrder } from '../../worker/domains/upstream/upstream.query.adapter';
import { findUpstreamSourceById } from '../../worker/domains/upstream/upstream.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 68：上游下单/查单终态失败带残余卡密防误交付与 Webhook 失败单号落库/迟到部分卡密隔离', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const webhookSecret = 'w68_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w68-group', name: 'Wave68 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w68-cat', name: 'Wave68 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w68-upstream-prod',
        title: 'Wave68 Upstream Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'auto_cards',
        deliveryType: 'card',
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'Wave68 Live Supplier',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w68.example.test/api/catalog',
        orderUrl: 'https://supplier-w68.example.test/api/order',
        queryOrderUrl: 'https://supplier-w68.example.test/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w68_api_key'),
        apiSecretEnc: await encryptSecret(ctx.env, 'w68_api_secret'),
        webhookSecretEnc: await encryptSecret(ctx.env, webhookSecret),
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
        upstreamItemId: 'SUP-ITEM-W68',
        upstreamSpecId: 'default',
        fulfillmentMode: 'upstream_only',
        routingStrategy: 'priority',
        priority: 1,
        cachedCost: 40,
        cachedStock: 50,
        isEnabled: 1,
        circuitBrokenReason: '',
      })
      .returning({ id: productUpstreamBindings.id });
    bindingId = binding.id;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  it('1. placeUpstreamOrder 遇到 HTTP 200 作废/失败终态（即使附带残余卡密）严禁误判 succeeded 或滞留 pending', async () => {
    const source = await findUpstreamSourceById(ctx.db, sourceId);
    if (!source) throw new Error('expected upstream source');

    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          code: 200,
          status: 'cancelled',
          order_no: 'UP-VOID-PLACE-1',
          cards: ['VOIDED-CARD-1', 'VOIDED-CARD-2'],
          msg: '供应商已取消订单',
        })
      )
    );

    const res = await placeUpstreamOrder(ctx.env, source, {
      upstreamItemId: 'SUP-ITEM-W68',
      upstreamSpecId: 'default',
      quantity: 2,
      outTradeNo: 'W68-OUT-1',
      unitCostHint: 40,
    });

    expect(res.status).toBe('pending');
    expect(res.cards).toEqual([]);
    expect(res.actualCost).toBe(0);
    expect(res.upstreamOrderNo).toBe('UP-VOID-PLACE-1');
    expect(res.errorMessage).toContain('已拦截交付');

    // 无残余卡密的终态失败（即使带 order_no）应直接判定 failed，不滞留 pending
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          code: 200,
          status: 'cancelled',
          order_no: 'UP-VOID-PLACE-2',
          cards: [],
          msg: '供应商已取消订单',
        })
      )
    );
    const resNoCards = await placeUpstreamOrder(ctx.env, source, {
      upstreamItemId: 'SUP-ITEM-W68',
      upstreamSpecId: 'default',
      quantity: 2,
      outTradeNo: 'W68-OUT-2',
      unitCostHint: 40,
    });
    expect(resNoCards.status).toBe('failed');
    expect(resNoCards.cards).toEqual([]);
    expect(resNoCards.upstreamOrderNo).toBe('UP-VOID-PLACE-2');
    expect(resNoCards.errorMessage).toContain('供应商已取消订单');
  });

  it('2. queryUpstreamOrder 遇到终态失败附带残余卡密直接判定 failed，且对称支持 data.order_no 与 data.card_info', async () => {
    const source = await findUpstreamSourceById(ctx.db, sourceId);
    if (!source) throw new Error('expected upstream source');

    // 2a. 终态 refunded 附带 1 条残余卡密：不能卡死在 pending
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: {
            status: 'refunded',
            order_no: 'UP-REFUND-Q1',
            card_info: ['VOIDED-PARTIAL-1'],
          },
          msg: '上游已退款作废',
        })
      )
    );
    const failedRes = await queryUpstreamOrder(ctx.env, source, {
      outTradeNo: 'W68-Q-FAIL',
      quantity: 2,
    });
    expect(failedRes.status).toBe('pending');
    expect(failedRes.cards).toEqual([]);
    expect(failedRes.upstreamOrderNo).toBe('UP-REFUND-Q1');
    expect(failedRes.errorMessage).toContain('已拦截交付');

    // 2b. 正常 delivered 返回 data.order_no + data.card_info：精确提取交付
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        Response.json({
          data: {
            status: 'delivered',
            order_no: 'UP-OK-Q2',
            card_info: ['LIVE-CARD-A', 'LIVE-CARD-B'],
            cost: 80,
          },
        })
      )
    );
    const okRes = await queryUpstreamOrder(ctx.env, source, {
      outTradeNo: 'W68-Q-OK',
      quantity: 2,
    });
    expect(okRes.status).toBe('succeeded');
    expect(okRes.upstreamOrderNo).toBe('UP-OK-Q2');
    expect(okRes.cards).toEqual(['LIVE-CARD-A', 'LIVE-CARD-B']);
    expect(okRes.actualCost).toBe(80);
  });

  it('3. Webhook 失败回调落库 upstream_order_no，阻断后续重放盗用同源单号串单', async () => {
    const localOrderNo = 'ORD-W68-WH-FAIL';
    await ctx.db.insert(orders).values({
      orderNo: localOrderNo,
      publicOrderNo: localOrderNo,
      productId,
      productTitle: 'Wave68 Upstream Product',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      contactEmail: 'buyer68@example.com',
      status: 'upstream_pending',
      paymentMethod: 'balance',
      channel: 'web',
    });

    const [up1] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: 'W68-IDEM-FAIL-1',
        sourceId,
        sourceName: 'Wave68 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W68',
        quantity: 1,
        upstreamCost: 40,
        status: 'timeout_unknown',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    const [up2] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'ORD-W68-OTHER',
        attemptNo: 1,
        idempotencyOutTradeNo: 'W68-IDEM-OTHER-2',
        sourceId,
        sourceName: 'Wave68 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W68',
        quantity: 1,
        upstreamCost: 40,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    const ts = Math.floor(Date.now() / 1000);
    const failPayload: Record<string, unknown> = {
      out_trade_no: 'W68-IDEM-FAIL-1',
      order_no: 'UP-SHARED-NO-68',
      status: 'failed',
      msg: '上游库存不足取消',
      timestamp: ts,
    };
    failPayload.sign = await signUpstreamParams('hmac_sha256', failPayload, webhookSecret);

    const failRes = await processUpstreamWebhook(
      ctx.env,
      sourceId,
      failPayload,
      new Headers(),
      'https://shop.example.test'
    );
    expect(failRes.status).toBe(200);
    expect(failRes.body.status).toBe('failed');

    const [persisted] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, up1.id))
      .limit(1);
    expect(persisted.status).toBe('failed');
    expect(persisted.upstreamOrderNo).toBe('UP-SHARED-NO-68');

    // 尝试用同一上游单号 UP-SHARED-NO-68 重放到另一笔 pending 采购单 -> 必须 409 拦截
    const replayPayload: Record<string, unknown> = {
      out_trade_no: 'W68-IDEM-OTHER-2',
      order_no: 'UP-SHARED-NO-68',
      status: 'delivered',
      cards: ['STOLEN-CARD-68'],
      timestamp: ts,
    };
    replayPayload.sign = await signUpstreamParams('hmac_sha256', replayPayload, webhookSecret);
    const replayRes = await processUpstreamWebhook(
      ctx.env,
      sourceId,
      replayPayload,
      new Headers(),
      'https://shop.example.test'
    );
    expect(replayRes.status).toBe(409);
    const [up2After] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, up2.id))
      .limit(1);
    expect(up2After.status).toBe('pending');
  });

  it('4. 已判定 failed 的采购单迟到收到部分卡密回执时，同样强制封存至 orphan 防凭证静默丢失', async () => {
    const [upFailed] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'ORD-W68-LATE-PARTIAL',
        attemptNo: 1,
        idempotencyOutTradeNo: 'W68-IDEM-LATE-PARTIAL',
        upstreamOrderNo: 'UP-LATE-PARTIAL-68',
        sourceId,
        sourceName: 'Wave68 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W68',
        quantity: 2,
        upstreamCost: 80,
        status: 'failed',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    const ts = Math.floor(Date.now() / 1000);
    const latePayload: Record<string, unknown> = {
      out_trade_no: 'W68-IDEM-LATE-PARTIAL',
      order_no: 'UP-LATE-PARTIAL-68',
      status: 'delivered',
      cards: ['LATE-ONLY-ONE-CARD'],
      timestamp: ts,
    };
    latePayload.sign = await signUpstreamParams('hmac_sha256', latePayload, webhookSecret);

    const res = await processUpstreamWebhook(
      ctx.env,
      sourceId,
      latePayload,
      new Headers(),
      'https://shop.example.test'
    );
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('orphan');

    const [row] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, upFailed.id))
      .limit(1);
    expect(row.status).toBe('orphan');
    expect(row.cardsJson).toBeTruthy();
  });
});
