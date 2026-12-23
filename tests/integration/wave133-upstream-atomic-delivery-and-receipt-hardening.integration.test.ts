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
import { processUpstreamWebhook } from '../../worker/domains/upstream/upstream.ops.service';
import {
  pollSingleUpstreamOrder,
  settleAsyncUpstreamCardsOutcome,
} from '../../worker/domains/upstream/upstream.poll.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetEdgeCacheInFlightForTest } from '../../worker/infra/edge-cache';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
    delete: vi.fn(async (req: Request) => store.delete(req.url)),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 133：上游原子交付防并发误标 orphan、非标量 Nonce 走私拦截与重放零缓存失效', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const whSecret = 'w133-upstream-wh-secret-2026';

  beforeEach(async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w133', name: 'W133 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w133', name: 'W133 分类', groupId: grp.id })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w133',
        title: 'W133 上游原子履约商品',
        categoryId: cat.id,
        basePrice: 88,
        deliveryType: 'auto',
      })
      .returning();
    productId = prod.id;

    const apiKeyEnc = await encryptSecret(ctx.env, 'w133-api-key');
    const apiSecretEnc = await encryptSecret(ctx.env, 'w133-api-secret');
    const webhookSecretEnc = await encryptSecret(ctx.env, whSecret);
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W133 真实上游货源',
        adapterType: 'generic_rest',
        baseUrl: 'https://supplier-w133.example.com',
        orderUrl: 'https://supplier-w133.example.com/api/order/create',
        queryOrderUrl: 'https://supplier-w133.example.com/api/order/query',
        authMode: 'hmac_sha256',
        apiKeyEnc,
        apiSecretEnc,
        webhookSecretEnc,
        cachedBalance: 1000,
        status: 'active',
      })
      .returning();
    sourceId = src.id;

    const [binding] = await ctx.db
      .insert(productUpstreamBindings)
      .values({
        productId,
        specId: 'default',
        sourceId,
        upstreamItemId: 'SKU-W133-01',
        upstreamSpecId: 'default',
        fulfillmentMode: 'upstream_only',
        routingStrategy: 'priority',
        priority: 1,
        cachedCost: 30,
        cachedStock: 20,
        isEnabled: 1,
        circuitBrokenReason: '',
      })
      .returning();
    bindingId = binding.id;
  });

  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W133-1] 并发多路结算与查单竞态下 orders/upstream_orders 原子跃迁，绝不误标 orphan 且 cachedStock 仅扣减一次', async () => {
    const orderNo = 'ORD-W133-RACE-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-w133@example.com',
      productId,
      productTitle: 'W133 上游原子履约商品',
      specId: 'default',
      quantity: 2,
      unitPrice: 44,
      totalAmount: 88,
      paymentMethod: 'balance',
      status: 'upstream_pending',
    });

    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId,
        sourceName: 'W133 真实上游货源',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SKU-W133-01',
        upstreamSpecId: 'default',
        quantity: 2,
        upstreamOrderNo: 'UP-W133-RACE-1001',
        upstreamCost: 60,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            order_no: 'UP-W133-RACE-1001',
            out_trade_no: `${orderNo}-A1`,
            status: 'completed',
            cards: ['W133-REAL-CARD-A', 'W133-REAL-CARD-B'],
            cost: 60,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const [r1, r2, r3] = await Promise.all([
      settleAsyncUpstreamCardsOutcome(ctx.env, {
        upOrder,
        sourceId,
        cards: ['W133-REAL-CARD-A', 'W133-REAL-CARD-B'],
        upstreamOrderNo: 'UP-W133-RACE-1001',
        actualCost: 60,
        originUrl: 'https://shop.example.com',
      }),
      settleAsyncUpstreamCardsOutcome(ctx.env, {
        upOrder,
        sourceId,
        cards: ['W133-REAL-CARD-A', 'W133-REAL-CARD-B'],
        upstreamOrderNo: 'UP-W133-RACE-1001',
        actualCost: 60,
        originUrl: 'https://shop.example.com',
      }),
      pollSingleUpstreamOrder(ctx.env, upOrder.id, 'https://shop.example.com'),
    ]);

    expect(r1.status).toBe('succeeded');
    expect(r2.status).toBe('succeeded');
    expect(r3.status).toBe('succeeded');

    const [finalOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(finalOrder?.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, orderNo, finalOrder?.deliveredPayload || '')).toBe(
      'W133-REAL-CARD-A\nW133-REAL-CARD-B'
    );

    const [finalUp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(finalUp?.status).toBe('succeeded');
    expect(finalUp?.errorMessage).toBe('');

    const [finalBinding] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.id, bindingId));
    expect(finalBinding?.cachedStock).toBe(18);
  });

  it('[W133-2] 上游签名回调携带对象/数组/布尔型非标量 nonce 时强制 401 拒绝，阻断防重放绕过', async () => {
    const orderNo = 'ORD-W133-NONCE-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-w133@example.com',
      productId,
      productTitle: 'W133 上游原子履约商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 88,
      totalAmount: 88,
      paymentMethod: 'balance',
      status: 'upstream_pending',
    });
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: orderNo,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderNo}-A1`,
      sourceId,
      sourceName: 'W133 真实上游货源',
      bindingId,
      productId,
      specId: 'default',
      upstreamItemId: 'SKU-W133-01',
      upstreamSpecId: 'default',
      quantity: 1,
      upstreamOrderNo: 'UP-W133-NONCE-1',
      upstreamCost: 30,
      status: 'pending',
      purpose: 'order_fulfill',
    });

    const nowSec = Math.floor(Date.now() / 1000);
    for (const badNonce of [{ nested: 1 }, ['arr-nonce'], true]) {
      const payload: Record<string, unknown> = {
        out_trade_no: `${orderNo}-A1`,
        trade_no: 'UP-W133-NONCE-1',
        status: 'completed',
        cards: ['W133-SMUGGLED-CARD'],
        timestamp: nowSec,
        nonce: badNonce,
      };
      payload.sign = await signUpstreamParams('hmac_sha256', payload, whSecret);
      const res = await processUpstreamWebhook(
        ctx.env,
        sourceId,
        payload,
        new Headers({ 'X-Webhook-Nonce': 'header-override-nonce' }),
        'https://shop.example.com'
      );
      expect(res.status).toBe(401);
      expect(String(res.body.error || '')).toContain('Nonce');
    }

    const [stillPending] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(stillPending?.status).toBe('upstream_pending');
  });

  it('[W133-3] 上游 Webhook 路由首次交付精准刷新目录边缘缓存，幂等重放保持 HIT 零额外失效，异步预拉入库同步刷新缓存', async () => {
    installMemoryEdgeCache();
    const orderNo = 'ORD-W133-CACHE-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-w133@example.com',
      productId,
      productTitle: 'W133 上游原子履约商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 88,
      totalAmount: 88,
      paymentMethod: 'balance',
      status: 'upstream_pending',
    });
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: orderNo,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderNo}-A1`,
      sourceId,
      sourceName: 'W133 真实上游货源',
      bindingId,
      productId,
      specId: 'default',
      upstreamItemId: 'SKU-W133-01',
      upstreamSpecId: 'default',
      quantity: 1,
      upstreamOrderNo: 'UP-W133-CACHE-1',
      upstreamCost: 30,
      status: 'pending',
      purpose: 'order_fulfill',
    });

    const warm1 = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(warm1.status).toBe(200);
    expect(warm1.headers.get('X-Edge-Cache')).toBe('MISS');
    const warm2 = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(warm2.headers.get('X-Edge-Cache')).toBe('HIT');

    const nowSec = Math.floor(Date.now() / 1000);
    const body: Record<string, unknown> = {
      out_trade_no: `${orderNo}-A1`,
      trade_no: 'UP-W133-CACHE-1',
      status: 'completed',
      cards: ['W133-CACHE-REAL-CARD-1'],
      cost: 30,
      timestamp: nowSec,
      nonce: 'w133-cache-nonce-1',
    };
    body.sign = await signUpstreamParams('hmac_sha256', body, whSecret);

    const first = await ctx.request(`https://shop.example.com/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(first.status).toBe(200);
    const afterDeliver1 = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(afterDeliver1.headers.get('X-Edge-Cache')).toBe('MISS');
    const afterDeliver2 = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(afterDeliver2.headers.get('X-Edge-Cache')).toBe('HIT');

    // 幂等重放相同已签名回执：返回 200 delivered 且边缘目录缓存保持 HIT 零失效
    const replay = await ctx.request(`https://shop.example.com/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    expect(replay.status).toBe(200);
    const afterReplay = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(afterReplay.headers.get('X-Edge-Cache')).toBe('HIT');

    // 异步预拉囤货 Webhook 入库：精准刷新 catalog 边缘缓存
    const [restockUp] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: '',
        attemptNo: 1,
        idempotencyOutTradeNo: 'PULL-W133-ASYNC-01',
        sourceId,
        sourceName: 'W133 真实上游货源',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SKU-W133-01',
        upstreamSpecId: 'default',
        quantity: 2,
        upstreamOrderNo: 'UP-W133-PULL-1',
        upstreamCost: 60,
        status: 'pending',
        purpose: 'restock_pull',
      })
      .returning();

    const pullBody: Record<string, unknown> = {
      out_trade_no: restockUp.idempotencyOutTradeNo,
      trade_no: 'UP-W133-PULL-1',
      status: 'completed',
      cards: ['W133-PULL-STOCK-01', 'W133-PULL-STOCK-02'],
      cost: 60,
      timestamp: nowSec + 2,
      nonce: 'w133-pull-nonce-1',
    };
    pullBody.sign = await signUpstreamParams('hmac_sha256', pullBody, whSecret);

    const pullResp = await ctx.request(`https://shop.example.com/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(pullBody),
    });
    expect(pullResp.status).toBe(200);
    const afterPull = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(afterPull.headers.get('X-Edge-Cache')).toBe('MISS');

    const stocked = await ctx.db.select().from(productCards).where(eq(productCards.productId, productId));
    expect(stocked).toHaveLength(2);
  });
});
