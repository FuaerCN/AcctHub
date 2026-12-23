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
import {
  procureAfterSaleReplacementForTicket,
  pullUpstreamCardsToLocalStock,
} from '../../worker/domains/upstream/upstream.recovery.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import {
  readDeliveryPayload,
  readStoredCredential,
  sealDeliveryPayload,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 125：上游同步下单状态空串防遮蔽、自定义 pending_values 全链路穿透与同步下单商户单号防串单', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const whSecret = 'w125-upstream-wh-secret-2026';

  beforeEach(async () => {
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w125', name: 'W125 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w125', name: 'W125 分类', groupId: grp.id })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w125',
        title: 'W125 上游履约商品',
        categoryId: cat.id,
        basePrice: 59.9,
        deliveryType: 'auto',
        warrantyType: 'replace',
        warrantyDays: 30,
      })
      .returning();
    productId = prod.id;

    const apiKeyEnc = await encryptSecret(ctx.env, 'w125-api-key');
    const apiSecretEnc = await encryptSecret(ctx.env, 'w125-api-secret');
    const webhookSecretEnc = await encryptSecret(ctx.env, whSecret);
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W125 真实上游货源',
        adapterType: 'generic_rest',
        baseUrl: 'https://supplier-w125.example.com',
        orderUrl: 'https://supplier-w125.example.com/api/order/create',
        queryOrderUrl: 'https://supplier-w125.example.com/api/order/query',
        authMode: 'hmac_sha256',
        apiKeyEnc,
        apiSecretEnc,
        webhookSecretEnc,
        responseMappingJson: JSON.stringify({
          pending_values: ['delivering', 'manual_review'],
        }),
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
        upstreamItemId: 'SKU-W125-01',
        upstreamSpecId: 'default',
        fulfillmentMode: 'upstream_only',
        routingStrategy: 'priority',
        priority: 1,
        cachedCost: 22,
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

  it('[W125-1] 同步下单顶层空串 status 不得遮蔽 data.status，且字符串 code="202" 正确进入 pending', async () => {
    const orderPending = 'ORD-W125-SHADOW-PEND';
    const orderFailed = 'ORD-W125-SHADOW-FAIL';
    const order202 = 'ORD-W125-CODE-202';
    for (const no of [orderPending, orderFailed, order202]) {
      await ctx.db.insert(orders).values({
        orderNo: no,
        publicOrderNo: `PUB-${no}`,
        contactEmail: 'buyer-w125@example.com',
        productId,
        productTitle: 'W125 上游履约商品',
        specId: 'default',
        quantity: 1,
        unitPrice: 59.9,
        totalAmount: 59.9,
        paymentMethod: 'balance',
        status: 'processing',
      });
    }

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 200,
            status: '',
            data: {
              status: 'pending',
              order_no: 'UP-W125-PEND-1',
              out_trade_no: `${orderPending}-A1`,
              cards: ['PLACEHOLDER-NOT-READY'],
              cost: 22,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 200,
            status: '',
            data: {
              status: 'failed',
              order_no: 'UP-W125-FAIL-1',
              out_trade_no: `${orderFailed}-A1`,
            },
            msg: '上游库存瞬时售罄',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: '202',
            data: {
              order_no: 'UP-W125-202-1',
              out_trade_no: `${order202}-A1`,
              cost: 22,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const r1 = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: orderPending,
      productId,
      specId: 'default',
      quantity: 1,
      contactEmail: 'buyer-w125@example.com',
      originUrl: 'https://shop.example.com',
    });
    expect(r1.status).toBe('upstream_pending');
    expect(r1.cards).toEqual([]);

    const r2 = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: orderFailed,
      productId,
      specId: 'default',
      quantity: 1,
      contactEmail: 'buyer-w125@example.com',
      originUrl: 'https://shop.example.com',
    });
    expect(r2.status).toBe('failed');
    expect(r2.errorMessage).toContain('上游库存瞬时售罄');

    const r3 = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: order202,
      productId,
      specId: 'default',
      quantity: 1,
      contactEmail: 'buyer-w125@example.com',
      originUrl: 'https://shop.example.com',
    });
    expect(r3.status).toBe('upstream_pending');
    expect(r3.upstreamCostTotal).toBe(22);
    const [up202] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, order202));
    expect(up202?.status).toBe('pending');
  });

  it('[W125-2] 自定义 pending_values 在查单与签名 Webhook 回调全链路阻断中间态误交付', async () => {
    const orderNo = 'ORD-W125-CUSTOM-PEND';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-w125@example.com',
      productId,
      productTitle: 'W125 上游履约商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 59.9,
      totalAmount: 59.9,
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
        sourceName: 'W125 真实上游货源',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SKU-W125-01',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamOrderNo: 'UP-W125-CUSTOM-1',
        upstreamCost: 22,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    // 1. 主动查单返回自定义在途态 "delivering" 且附带占位文案，必须保持 pending
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            order_no: 'UP-W125-CUSTOM-1',
            out_trade_no: `${orderNo}-A1`,
            status: 'delivering',
            cards: ['INTERMEDIATE-ALLOCATING'],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const pollRes = await pollSingleUpstreamOrder(ctx.env, upOrder.id, 'https://shop.example.com');
    expect(pollRes.status).toBe('pending');
    expect(pollRes.cards).toEqual([]);

    // 2. 签名回调返回自定义在途态 "manual_review" 且附带占位文案，必须保持 pending
    const nowSec = Math.floor(Date.now() / 1000);
    const reviewBody: Record<string, unknown> = {
      out_trade_no: `${orderNo}-A1`,
      trade_no: 'UP-W125-CUSTOM-1',
      status: 'manual_review',
      cards: ['MANUAL-REVIEW-HOLD'],
      timestamp: nowSec,
      nonce: 'w125-nonce-review',
    };
    reviewBody.sign = await signUpstreamParams('hmac_sha256', reviewBody, whSecret);
    const whReview = await processUpstreamWebhook(
      ctx.env,
      sourceId,
      reviewBody,
      new Headers(),
      'https://shop.example.com'
    );
    expect(whReview.status).toBe(200);
    expect(whReview.body.status).toBe('pending');

    const [orderAfterReview] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(orderAfterReview?.status).toBe('upstream_pending');

    // 3. 最终签名回调返回 "completed" + 真实凭证，原子交付
    const finalBody: Record<string, unknown> = {
      out_trade_no: `${orderNo}-A1`,
      trade_no: 'UP-W125-CUSTOM-1',
      status: 'completed',
      cards: ['REAL-W125-CRED-9001'],
      cost: 22,
      timestamp: nowSec + 1,
      nonce: 'w125-nonce-final',
    };
    finalBody.sign = await signUpstreamParams('hmac_sha256', finalBody, whSecret);
    const whFinal = await processUpstreamWebhook(
      ctx.env,
      sourceId,
      finalBody,
      new Headers(),
      'https://shop.example.com'
    );
    expect(whFinal.status).toBe(200);
    expect(whFinal.body.status).toBe('delivered');

    const [deliveredOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(deliveredOrder?.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, orderNo, deliveredOrder?.deliveredPayload || '')).toBe(
      'REAL-W125-CRED-9001'
    );
  });

  it('[W125-3] 同步下单与预拉囤货检测到上游回显错配商户单号时立即封存 orphan 并阻断交付/入库', async () => {
    const orderNo = 'ORD-W125-MISMATCH-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-w125@example.com',
      productId,
      productTitle: 'W125 上游履约商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 59.9,
      totalAmount: 59.9,
      paymentMethod: 'balance',
      status: 'processing',
    });

    vi.spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 200,
            data: {
              order_no: 'UP-BRAND-NEW-9991',
              out_trade_no: 'ORD-OTHER-TENANT-999-A1',
              status: 'completed',
              cards: ['STOLEN-CROSS-ORDER-CARD-1'],
              cost: 22,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            code: 200,
            data: {
              order_no: 'UP-BRAND-NEW-9992',
              idempotency_key: 'PULL-FOREIGN-BATCH-999',
              status: 'completed',
              cards: ['STOLEN-PULL-CARD-1'],
              cost: 22,
            },
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    // 1. 实时履约下单拦截
    const procRes = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: orderNo,
      productId,
      specId: 'default',
      quantity: 1,
      contactEmail: 'buyer-w125@example.com',
      originUrl: 'https://shop.example.com',
    });
    expect(procRes.status).toBe('failed');
    expect(procRes.cards).toEqual([]);
    expect(procRes.errorMessage).toContain('ORD-OTHER-TENANT-999-A1');
    const [upFulfill] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, orderNo));
    expect(upFulfill?.status).toBe('orphan');
    const sealed1 = await readStoredCredential(
      ctx.env,
      upFulfill?.cardsJson || '[]',
      `upstream-cards:${upFulfill?.id}`
    );
    expect(JSON.parse(sealed1)).toEqual(['STOLEN-CROSS-ORDER-CARD-1']);

    // 2. 预拉囤货下单拦截（严禁入库 product_cards）
    await expect(
      pullUpstreamCardsToLocalStock(ctx.env, {
        bindingId,
        quantity: 1,
        originUrl: 'https://shop.example.com',
      })
    ).rejects.toThrow(/PULL-FOREIGN-BATCH-999/);
    const cardsInStock = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.productId, productId));
    expect(cardsInStock).toHaveLength(0);
  });

  it('[W125-4] 售后换新同步采购检测到上游回显错配商户单号时立即转 orphan 且不交付错配卡密', async () => {
    const orderNo = 'ORD-W125-REPL-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      contactEmail: 'buyer-w125@example.com',
      productId,
      productTitle: 'W125 上游履约商品',
      specId: 'default',
      quantity: 1,
      unitPrice: 59.9,
      totalAmount: 59.9,
      paymentMethod: 'balance',
      status: 'delivered',
      deliveredAt: new Date().toISOString(),
      deliveredPayload: await sealDeliveryPayload(ctx.env, orderNo, 'ORIG-CARD-001'),
    });
    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W125-001',
        orderNo,
        contactEmail: 'buyer-w125@example.com',
        category: 'after_sale',
        subject: '质保换新测试',
        status: 'open',
      })
      .returning();

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            order_no: 'UP-REPL-MISMATCH-777',
            customer_ref: 'REPL-OTHER-TICKET-999',
            status: 'completed',
            cards: ['WRONG-REPL-CARD-777'],
            cost: 22,
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const receipt = await procureAfterSaleReplacementForTicket(ctx.env, {
      ticketId: ticket.id,
      quantity: 1,
      originUrl: 'https://shop.example.com',
    });
    expect(receipt.status).toBe('orphan');
    expect(receipt.cards).toEqual([]);
    const [upRepl] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.replacementTicketId, ticket.id));
    expect(upRepl?.status).toBe('orphan');
    expect(upRepl?.errorMessage).toContain('REPL-OTHER-TICKET-999');
  });
});
