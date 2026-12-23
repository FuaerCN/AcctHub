import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { verifyAndParseUpstreamWebhook } from '../../worker/domains/upstream/upstream.catalog.adapter';
import { retryLocalOrderProcurement } from '../../worker/domains/upstream/upstream.ops.service';
import { placeUpstreamOrder } from '../../worker/domains/upstream/upstream.order.adapter';
import { queryUpstreamOrder } from '../../worker/domains/upstream/upstream.query.adapter';
import { pullUpstreamCardsToLocalStock } from '../../worker/domains/upstream/upstream.recovery.service';
import { findUpstreamSourceById } from '../../worker/domains/upstream/upstream.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 60：上游供应链履约幂等、作废终态防误交付、非 2xx 单号保留与预拉/重试 orphan 封存', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const webhookSecret = 'w60_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w60-group', name: 'Wave60 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w60-cat', name: 'Wave60 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w60-upstream-prod',
        title: 'Wave60 Upstream Product',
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
        name: 'Wave60 Live Supplier',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w60.example.test/api/catalog',
        orderUrl: 'https://supplier-w60.example.test/api/order',
        queryOrderUrl: 'https://supplier-w60.example.test/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w60_api_key'),
        apiSecretEnc: await encryptSecret(ctx.env, 'w60_api_secret'),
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
        upstreamItemId: 'SUP-ITEM-W60',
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
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W60-1] blocks voided/expired/closed/revoked/aborted webhook & query receipts from delivering stale cards', async () => {
    const source = await findUpstreamSourceById(ctx.db, sourceId);
    if (!source) throw new Error('expected upstream source');

    const nowSec = Math.floor(Date.now() / 1000);
    for (const badStatus of ['voided', 'expired', 'closed', 'revoked', 'aborted']) {
      // 1a. 附带陈旧卡密且处于终态失败状态的 Webhook 不得判定为 succeeded
      const bodyWithCards: Record<string, unknown> = {
        out_trade_no: 'ORD-W60-WH-1',
        order_no: 'UP-W60-VOID',
        status: badStatus,
        cards: ['STALE-REVOKED-KEY-001'],
        timestamp: nowSec,
      };
      const sig1 = await signUpstreamParams('hmac_sha256', bodyWithCards, webhookSecret);
      const parsed1 = await verifyAndParseUpstreamWebhook(
        ctx.env,
        source,
        { ...bodyWithCards, sign: sig1 },
        new Headers()
      );
      expect(parsed1.verified).toBe(true);
      expect(parsed1.status, `webhook ${badStatus} with cards must not be succeeded`).not.toBe('succeeded');

      // 1b. 空卡密且处于终态失败状态的 Webhook 判定为 failed
      const bodyNoCards: Record<string, unknown> = {
        out_trade_no: 'ORD-W60-WH-2',
        order_no: 'UP-W60-VOID-2',
        status: badStatus,
        cards: [],
        timestamp: nowSec,
      };
      const sig2 = await signUpstreamParams('hmac_sha256', bodyNoCards, webhookSecret);
      const parsed2 = await verifyAndParseUpstreamWebhook(
        ctx.env,
        source,
        { ...bodyNoCards, sign: sig2 },
        new Headers()
      );
      expect(parsed2.verified).toBe(true);
      expect(parsed2.status, `webhook ${badStatus} without cards should be failed`).toBe('failed');
    }

    // 2. 主动查单 queryUpstreamOrder 返回 status=revoked 且附带卡密时不得返回 succeeded；closed 且空卡密判定为 failed
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({ order_no: 'UP-W60-Q1', status: 'revoked', cards: ['REVOKED-CARD-999'] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const q1 = await queryUpstreamOrder(ctx.env, source, {
      outTradeNo: 'ORD-W60-Q1',
      upstreamOrderNo: 'UP-W60-Q1',
      quantity: 1,
    });
    expect(q1.status).toBe('pending');
    expect(q1.cards).toEqual([]);

    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ order_no: 'UP-W60-Q2', status: 'closed', cards: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const q2 = await queryUpstreamOrder(ctx.env, source, {
      outTradeNo: 'ORD-W60-Q2',
      upstreamOrderNo: 'UP-W60-Q2',
      quantity: 1,
    });
    expect(q2.status).toBe('failed');
  });

  it('[W60-2] preserves upstreamOrderNo across multi-path fallbacks on non-2xx HTTP responses without [object Object]', async () => {
    const source = await findUpstreamSourceById(ctx.db, sourceId);
    if (!source) throw new Error('expected upstream source');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ order_no: 'UP-502-RECOVERABLE', error: 'gateway timeout' }), {
        status: 502,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const r1 = await placeUpstreamOrder(ctx.env, source, {
      upstreamItemId: 'SUP-ITEM-W60',
      quantity: 1,
      outTradeNo: 'ORD-W60-502-A1',
      unitCostHint: 40,
    });
    expect(r1.status).toBe('timeout_unknown');
    expect(r1.upstreamOrderNo).toBe('UP-502-RECOVERABLE');

    // data.trade_no 为非字符串对象时不得被序列化为 "[object Object]"
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ data: { trade_no: { nested: true }, order_no: 'UP-409-SAFE' } }), {
        status: 409,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    const r2 = await placeUpstreamOrder(ctx.env, source, {
      upstreamItemId: 'SUP-ITEM-W60',
      quantity: 1,
      outTradeNo: 'ORD-W60-409-A1',
      unitCostHint: 40,
    });
    expect(r2.status).toBe('timeout_unknown');
    expect(r2.upstreamOrderNo).toBe('UP-409-SAFE');
  });

  it('[W60-3] blocks built-in sample credentials on sync pullUpstreamCardsToLocalStock and quarantines to orphan', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          order_no: 'UP-W60-PULL-SAMPLE',
          total_deducted: 40,
          cards: ['vip.demo@accthub.mail----Pass!Demo123----2FA:JBSWY3DPEHPK3PXP'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await expect(
      pullUpstreamCardsToLocalStock(ctx.env, {
        bindingId,
        quantity: 1,
        originUrl: 'https://shop.example.test',
      })
    ).rejects.toThrow(/内置演示样例卡密/);

    const stockedCards = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.productId, productId));
    expect(stockedCards).toHaveLength(0);

    const upRows = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.upstreamOrderNo, 'UP-W60-PULL-SAMPLE'));
    expect(upRows).toHaveLength(1);
    expect(upRows[0].status).toBe('orphan');
  });

  it('[W60-4] rejects sub-site private orders in retryLocalOrderProcurement and seals orphan when CAS delivery loses a concurrent refund race', async () => {
    // 1. 分站私有商品订单必须被拒绝
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W60-PRIVATE',
      productId,
      productOwnerAgentId: 99,
      specId: 'default',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      contactEmail: 'buyer@example.test',
      status: 'fulfillment_failed',
      paymentMethod: 'balance',
      productTitle: 'Private Product',
    });
    await expect(
      retryLocalOrderProcurement(ctx.env, 'ORD-W60-PRIVATE', sourceId, 'https://shop.example.test')
    ).rejects.toThrow(/分站私有商品订单/);

    // 2. 主站订单在上游返回真实卡密期间并发转为 refunded -> upstream_orders 必须封存为 orphan
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W60-RACE',
      productId,
      productOwnerAgentId: 0,
      specId: 'default',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      contactEmail: 'race@example.test',
      status: 'fulfillment_failed',
      paymentMethod: 'balance',
      productTitle: 'Main Site Product',
    });

    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      // 模拟上游 HTTP 请求在途期间并发退款完成
      await ctx.db.update(orders).set({ status: 'refunded' }).where(eq(orders.orderNo, 'ORD-W60-RACE'));
      return new Response(
        JSON.stringify({
          code: 200,
          order_no: 'UP-W60-RACE-PAID',
          total_deducted: 40,
          cards: ['LIVE-REAL-KEY-W60-9999'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await expect(
      retryLocalOrderProcurement(ctx.env, 'ORD-W60-RACE', sourceId, 'https://shop.example.test')
    ).rejects.toThrow(/订单状态已变更/);

    const raceUpRows = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, 'ORD-W60-RACE'));
    expect(raceUpRows).toHaveLength(1);
    expect(raceUpRows[0].status).toBe('orphan');
    expect(raceUpRows[0].errorMessage).toContain('CAS 失败');
  });
});
