import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  supportTickets,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import {
  executeUpstreamProcurement,
  pollSingleUpstreamOrder,
} from '../../worker/domains/upstream/upstream.fulfillment.service';
import { processUpstreamWebhook } from '../../worker/domains/upstream/upstream.ops.service';
import { pullUpstreamCardsToLocalStock } from '../../worker/domains/upstream/upstream.recovery.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import {
  readDeliveryPayload,
  readStoredCredential,
  sealDeliveryPayload,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 117：上游供应链并发回执竞态收敛、预拉囤货熔断门禁、查单商户单号防串单与换新重复卡密即时隔离', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const whSecret = 'w117-upstream-wh-secret-2026';

  beforeEach(async () => {
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w117', name: 'W117 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w117', name: 'W117 分类', groupId: grp.id })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w117',
        title: 'W117 上游履约商品',
        categoryId: cat.id,
        basePrice: 49.9,
        deliveryType: 'auto',
        warrantyType: 'replace',
        warrantyDays: 30,
      })
      .returning();
    productId = prod.id;

    const apiKeyEnc = await encryptSecret(ctx.env, 'w117-api-key');
    const apiSecretEnc = await encryptSecret(ctx.env, 'w117-api-secret');
    const webhookSecretEnc = await encryptSecret(ctx.env, whSecret);
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W117 真实上游货源',
        adapterType: 'generic_rest',
        baseUrl: 'https://supplier-w117.example.com',
        orderUrl: 'https://supplier-w117.example.com/api/order/create',
        queryOrderUrl: 'https://supplier-w117.example.com/api/order/query',
        authMode: 'hmac_sha256',
        apiKeyEnc,
        apiSecretEnc,
        webhookSecretEnc,
        cachedBalance: 500,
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
        upstreamItemId: 'SKU-W117-01',
        upstreamSpecId: 'default',
        fulfillmentMode: 'upstream_only',
        routingStrategy: 'priority',
        priority: 1,
        cachedCost: 20,
        cachedStock: 50,
        isEnabled: 1,
        circuitBrokenReason: '',
      })
      .returning();
    bindingId = binding.id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W117-1] reconciles webhook settlement when sync placeUpstreamOrder returns timeout_unknown', async () => {
    const orderNo = 'ORD-W117-RACE-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-w117@example.com',
      productId,
      productTitle: 'W117 上游履约商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 49.9,
      totalAmount: 49.9,
      paymentMethod: 'balance',
      status: 'processing',
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const parsedBody = JSON.parse(String(init?.body || '{}')) as { out_trade_no?: string };
      const whPayload: Record<string, unknown> = {
        out_trade_no: parsedBody.out_trade_no,
        trade_no: 'UP-W117-RACE-9001',
        status: 'delivered',
        cards: ['W117-REAL-KEY-ALPHA'],
        cost: 20,
        timestamp: Math.floor(Date.now() / 1000),
        nonce: 'w117-nonce-race-1',
      };
      whPayload.sign = await signUpstreamParams('hmac_sha256', whPayload, whSecret);
      const whRes = await processUpstreamWebhook(
        ctx.env,
        sourceId,
        whPayload,
        new Headers({ 'content-type': 'application/json' }),
        'https://shop.example.com'
      );
      expect(whRes.status).toBe(200);
      expect(whRes.body.status).toBe('delivered');
      return new Response('Gateway Timeout', { status: 504 });
    });

    const outcome = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: orderNo,
      productId,
      specId: 'default',
      quantity: 1,
      contactEmail: 'buyer-w117@example.com',
      originUrl: 'https://shop.example.com',
      purpose: 'order_fulfill',
    });

    expect(outcome.status).toBe('delivered');
    expect(outcome.replayed).toBe(true);
    expect(outcome.cards).toEqual(['W117-REAL-KEY-ALPHA']);
    expect(outcome.upstreamOrderNo).toBe('UP-W117-RACE-9001');

    const [ord] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
    expect(ord.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, orderNo, ord.deliveredPayload)).toBe('W117-REAL-KEY-ALPHA');
  });

  it('[W117-2] blocks pullUpstreamCardsToLocalStock when source is disabled, binding is disabled, or binding is circuit-broken', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    await ctx.db.update(upstreamSources).set({ status: 'disabled' }).where(eq(upstreamSources.id, sourceId));
    await expect(
      pullUpstreamCardsToLocalStock(ctx.env, {
        bindingId,
        quantity: 2,
        originUrl: 'https://shop.example.com',
      })
    ).rejects.toThrow('关联上游货源已停用，禁止预拉囤货采购');

    await ctx.db.update(upstreamSources).set({ status: 'active' }).where(eq(upstreamSources.id, sourceId));
    await ctx.db
      .update(productUpstreamBindings)
      .set({ isEnabled: 0 })
      .where(eq(productUpstreamBindings.id, bindingId));
    await expect(
      pullUpstreamCardsToLocalStock(ctx.env, {
        bindingId,
        quantity: 2,
        originUrl: 'https://shop.example.com',
      })
    ).rejects.toThrow('该上游 SKU 路由绑定已停用，禁止预拉囤货采购');

    await ctx.db
      .update(productUpstreamBindings)
      .set({ isEnabled: 1, circuitBrokenReason: '成本暴涨熔断' })
      .where(eq(productUpstreamBindings.id, bindingId));
    await expect(
      pullUpstreamCardsToLocalStock(ctx.env, {
        bindingId,
        quantity: 2,
        originUrl: 'https://shop.example.com',
      })
    ).rejects.toThrow('该上游 SKU 路由绑定已熔断（成本暴涨熔断），禁止预拉囤货采购');

    expect(fetchSpy).not.toHaveBeenCalled();
    const upRows = await ctx.db.select().from(upstreamOrders);
    expect(upRows).toHaveLength(0);
  });

  it('[W117-3] reconciles restock_pull webhook settlement when sync pullUpstreamCardsToLocalStock times out', async () => {
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      const parsedBody = JSON.parse(String(init?.body || '{}')) as { out_trade_no?: string };
      const whPayload: Record<string, unknown> = {
        out_trade_no: parsedBody.out_trade_no,
        trade_no: 'UP-W117-PULL-7701',
        status: 'delivered',
        cards: ['W117-RESTOCK-A1', 'W117-RESTOCK-A2'],
        cost: 40,
        timestamp: Math.floor(Date.now() / 1000),
        nonce: 'w117-nonce-pull-1',
      };
      whPayload.sign = await signUpstreamParams('hmac_sha256', whPayload, whSecret);
      const whRes = await processUpstreamWebhook(
        ctx.env,
        sourceId,
        whPayload,
        new Headers({ 'content-type': 'application/json' }),
        'https://shop.example.com'
      );
      expect(whRes.status).toBe(200);
      expect(whRes.body.status).toBe('delivered');
      return new Response('Timeout', { status: 504 });
    });

    const res = await pullUpstreamCardsToLocalStock(ctx.env, {
      bindingId,
      quantity: 2,
      originUrl: 'https://shop.example.com',
    });

    expect(res.status).toBe('succeeded');
    expect(res.imported).toBe(2);
    expect(res.upstreamOrderNo).toBe('UP-W117-PULL-7701');
    expect(res.cards).toEqual(['W117-RESTOCK-A1', 'W117-RESTOCK-A2']);

    const stockRows = await ctx.db.select().from(productCards).where(eq(productCards.productId, productId));
    expect(stockRows).toHaveLength(2);
  });

  it('[W117-4] quarantines active poll response to orphan when echoed out_trade_no mismatches bound idempotency key', async () => {
    const orderNo = 'ORD-W117-POLL-MISMATCH';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-poll@example.com',
      productId,
      productTitle: 'W117 上游履约商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 49.9,
      totalAmount: 49.9,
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
        sourceName: 'W117 真实上游货源',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SKU-W117-01',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamCost: 20,
        status: 'timeout_unknown',
        purpose: 'order_fulfill',
      })
      .returning();

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            out_trade_no: 'ORD-OTHER-TENANT-A1',
            order_no: 'UP-WRONG-9999',
            status: 'delivered',
            cards: ['WRONG-BUYER-SECRET-KEY'],
            cost: 20,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const pollRes = await pollSingleUpstreamOrder(ctx.env, upOrder.id, 'https://shop.example.com');
    expect(pollRes.status).toBe('orphan');
    expect(pollRes.cards).toEqual([]);
    expect(pollRes.errorMessage).toContain('ORD-OTHER-TENANT-A1');

    const [ord] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
    expect(ord.status).toBe('upstream_pending');

    const [updatedUp] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, upOrder.id))
      .limit(1);
    expect(updatedUp.status).toBe('orphan');
  });

  it('[W117-5] immediately quarantines intra-batch duplicate replacement cards on active poll without polluting original order', async () => {
    const orderNo = 'ORD-W117-RP-DUP';
    const sealedInitial = await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD-1\nORIG-CARD-2');
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-rp@example.com',
      productId,
      productTitle: 'W117 上游履约商品',
      specId: 'default',
      quantity: 2,
      unitPrice: 49.9,
      totalAmount: 99.8,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredPayload: sealedInitial,
      deliveredAt: new Date().toISOString(),
    });

    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W117-DUP-01',
        orderNo,
        contactEmail: 'buyer-rp@example.com',
        category: 'after_sale',
        subject: '两张卡密需要换新',
        status: 'open',
      })
      .returning();

    const [rpOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId,
        sourceName: 'W117 真实上游货源',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SKU-W117-01',
        upstreamSpecId: 'default',
        quantity: 2,
        upstreamCost: 40,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning();

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            out_trade_no: rpOrder.idempotencyOutTradeNo,
            order_no: 'UP-W117-RP-DUP-88',
            status: 'delivered',
            cards: ['DUP-REPLACE-KEY-X', 'DUP-REPLACE-KEY-X'],
            cost: 40,
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      )
    );

    const pollRes = await pollSingleUpstreamOrder(ctx.env, rpOrder.id, 'https://shop.example.com');
    expect(pollRes.status).toBe('orphan');
    expect(pollRes.cards).toEqual([]);

    const [updatedRp] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, rpOrder.id))
      .limit(1);
    expect(updatedRp.status).toBe('orphan');
    expect(updatedRp.errorMessage).toContain('重复卡密');
    const savedCardsRaw = await readStoredCredential(
      ctx.env,
      updatedRp.cardsJson,
      `upstream-cards:${rpOrder.id}`
    );
    expect(JSON.parse(savedCardsRaw)).toEqual(['DUP-REPLACE-KEY-X', 'DUP-REPLACE-KEY-X']);

    const [ord] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
    expect(await readDeliveryPayload(ctx.env, orderNo, ord.deliveredPayload)).toBe(
      'ORIG-CARD-1\nORIG-CARD-2'
    );
  });
});
