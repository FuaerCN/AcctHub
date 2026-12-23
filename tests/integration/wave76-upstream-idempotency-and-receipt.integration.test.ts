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
import {
  pollSingleUpstreamOrder,
  settleAsyncUpstreamCardsOutcome,
} from '../../worker/domains/upstream/upstream.poll.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 76：上游表单回调 HPP/原型链隔离、并发同单零误报、非活跃采购单防漂移与不完整查单队头推进', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const webhookSecret = 'w76_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w76-group', name: 'Wave76 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w76-cat', name: 'Wave76 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w76-upstream-prod',
        title: 'Wave76 Upstream Product',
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
        name: 'Wave76 Live Supplier',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w76.example.test/api/catalog',
        orderUrl: 'https://supplier-w76.example.test/api/order',
        queryOrderUrl: 'https://supplier-w76.example.test/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w76_api_key'),
        apiSecretEnc: await encryptSecret(ctx.env, 'w76_api_secret'),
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
        upstreamItemId: 'SUP-ITEM-W76',
        upstreamSpecId: 'default',
        fulfillmentMode: 'upstream_only',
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

  async function seedPendingOrder(orderNo: string, qty = 1, orderStatus = 'upstream_pending') {
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave76 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: qty,
      unitPrice: 100,
      totalAmount: 100 * qty,
      contactEmail: 'buyer-w76@example.test',
      status: orderStatus,
      fulfillmentSource: orderStatus === 'delivered' ? 'local' : 'upstream',
      upstreamStatus: orderStatus === 'delivered' ? '' : 'pending',
    });

    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId,
        sourceName: 'Wave76 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W76',
        upstreamSpecId: 'default',
        quantity: qty,
        upstreamOrderNo: '',
        upstreamCost: 40 * qty,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();
    return upOrder;
  }

  it('1. 表单 Webhook 拒绝冲突同名参数 (HPP) 与原型链保留键，正常签名表单顺利交付', async () => {
    const orderNo = 'ORD-W76-FORM-01';
    await seedPendingOrder(orderNo, 1);

    const nowSec = Math.floor(Date.now() / 1000);
    // 1a. 冲突同名参数 (HPP) 应被 400 拒绝
    const hppRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `out_trade_no=${orderNo}-A1&timestamp=1000&timestamp=${nowSec}&status=delivered&card=LIVE-W76-CARD-1&sign=dummy`,
    });
    expect(hppRes.status).toBe(400);

    // 1b. 原型链保留键 __proto__ / constructor 应被 400 拒绝
    const protoRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: `__proto__=polluted&out_trade_no=${orderNo}-A1&timestamp=${nowSec}&sign=dummy`,
    });
    expect(protoRes.status).toBe(400);

    // 1c. 正常单值签名表单回执可顺利交付
    const formPayload = {
      out_trade_no: `${orderNo}-A1`,
      trade_no: 'UP-W76-FORM-9001',
      status: 'delivered',
      card: 'LIVE-W76-CARD-REAL-001',
      cost: '40',
      timestamp: String(nowSec),
    };
    const sig = await signUpstreamParams('hmac_sha256', formPayload, webhookSecret);
    const params = new URLSearchParams({ ...formPayload, sign: sig });
    const okRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { status: string };
    expect(okBody.status).toBe('delivered');

    const [ord] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ord.status).toBe('delivered');
    expect(ord.upstreamOrderNo).toBe('UP-W76-FORM-9001');
  });

  it('2. 并发同单出卡回执不误报 orphan，次发协程返回 succeeded 且无账实分裂', async () => {
    const orderNo = 'ORD-W76-RACE-02';
    const upOrder = await seedPendingOrder(orderNo, 1);

    const [r1, r2] = await Promise.all([
      settleAsyncUpstreamCardsOutcome(ctx.env, {
        upOrder,
        sourceId,
        cards: ['LIVE-W76-RACE-CARD-01'],
        upstreamOrderNo: 'UP-W76-RACE-9002',
        actualCost: 40,
        originUrl: 'https://shop.example.test',
      }),
      settleAsyncUpstreamCardsOutcome(ctx.env, {
        upOrder,
        sourceId,
        cards: ['LIVE-W76-RACE-CARD-01'],
        upstreamOrderNo: 'UP-W76-RACE-9002',
        actualCost: 40,
        originUrl: 'https://shop.example.test',
      }),
    ]);

    expect(r1.status).toBe('succeeded');
    expect(r2.status).toBe('succeeded');

    const [freshUp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(freshUp.status).toBe('succeeded');
    const [freshOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(freshOrd.status).toBe('delivered');
  });

  it('3. 非活跃采购单 (failed) 严禁触发本地交付 CAS，且本地库存已交付单准确归因封存 orphan', async () => {
    // 3a. upOrder 快照曾为 pending，但在落库前已被并发置为 failed -> CAS 必须拒绝交付本地订单
    const orderNoA = 'ORD-W76-STALE-03A';
    const upOrderA = await seedPendingOrder(orderNoA, 1);
    await ctx.db
      .update(upstreamOrders)
      .set({ status: 'failed', errorMessage: '并发已判定失败' })
      .where(eq(upstreamOrders.id, upOrderA.id));

    const settledA = await settleAsyncUpstreamCardsOutcome(ctx.env, {
      upOrder: upOrderA,
      sourceId,
      cards: ['LIVE-W76-STALE-CARD-A'],
      upstreamOrderNo: 'UP-W76-STALE-9003A',
      actualCost: 40,
      originUrl: 'https://shop.example.test',
    });
    expect(settledA.status).toBe('pending');

    const [ordA] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNoA));
    expect(ordA.status).toBe('upstream_pending');
    const [upA] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrderA.id));
    expect(upA.status).toBe('failed');

    // 3b. 本地订单已通过本地库存 delivered (upstreamStatus='') -> 迟到上游出卡应归因已交付并封存 orphan
    const orderNoB = 'ORD-W76-LOCAL-03B';
    const upOrderB = await seedPendingOrder(orderNoB, 1, 'delivered');
    const settledB = await settleAsyncUpstreamCardsOutcome(ctx.env, {
      upOrder: upOrderB,
      sourceId,
      cards: ['LIVE-W76-LATE-LOCAL-B'],
      upstreamOrderNo: 'UP-W76-LATE-9003B',
      actualCost: 40,
      originUrl: 'https://shop.example.test',
    });
    expect(settledB.status).toBe('orphan');
    const [upB] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrderB.id));
    expect(upB.status).toBe('orphan');
    expect(upB.errorMessage).toContain('已由其他采购尝试或人工补发交付');
  });

  it('4. 轮询查单返回不完整卡密时推进 retryCount 与错误留痕，避免队头死锁阻塞', async () => {
    const orderNo = 'ORD-W76-POLL-04';
    const upOrder = await seedPendingOrder(orderNo, 2);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          status: 'delivered',
          order_no: 'UP-W76-PARTIAL-9004',
          cards: ['LIVE-W76-ONLY-ONE-CARD'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const pollRes = await pollSingleUpstreamOrder(ctx.env, upOrder.id, 'https://shop.example.test');
    expect(pollRes.status).toBe('pending');

    const [freshUp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(freshUp.status).toBe('pending');
    expect(freshUp.retryCount).toBe(1);
    expect(freshUp.upstreamOrderNo).toBe('UP-W76-PARTIAL-9004');
  });
});
