import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  adminAuditLogs,
  categories,
  categoryGroups,
  orders,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { finalizeOrderDeliveryWithCards } from '../../worker/domains/upstream/upstream.fulfillment.service';
import {
  manualFulfillLocalOrder,
  processUpstreamWebhook,
  retryLocalOrderProcurement,
} from '../../worker/domains/upstream/upstream.ops.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 109：上游交付 deliveredAt 落库、并发重试孤儿封存、人工补发竞态审计隔离与失败回执错误透传', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  const whSecret = 'w109-upstream-wh-secret-2026';

  beforeEach(async () => {
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w109', name: 'W109 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w109', name: 'W109 分类', groupId: grp.id })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w109',
        title: 'W109 上游履约商品',
        categoryId: cat.id,
        basePrice: 39.9,
        deliveryType: 'auto',
      })
      .returning();
    productId = prod.id;

    const apiKeyEnc = await encryptSecret(ctx.env, 'w109-api-key');
    const apiSecretEnc = await encryptSecret(ctx.env, 'w109-api-secret');
    const webhookSecretEnc = await encryptSecret(ctx.env, whSecret);
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W109 真实上游货源',
        adapterType: 'generic_rest',
        baseUrl: 'https://supplier-w109.example.com',
        orderUrl: 'https://supplier-w109.example.com/api/order/create',
        queryOrderUrl: 'https://supplier-w109.example.com/api/order/query',
        authMode: 'hmac_sha256',
        apiKeyEnc,
        apiSecretEnc,
        webhookSecretEnc,
        cachedBalance: 500,
        status: 'active',
      })
      .returning();
    sourceId = src.id;

    await ctx.db.insert(productUpstreamBindings).values({
      productId,
      specId: 'default',
      sourceId,
      upstreamItemId: 'SKU-W109-01',
      upstreamSpecId: 'default',
      fulfillmentMode: 'upstream_only',
      routingStrategy: 'priority',
      priority: 1,
      cachedCost: 18,
      cachedStock: 50,
      isEnabled: 1,
      circuitBrokenReason: '',
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.close();
  });

  it('1. finalizeOrderDeliveryWithCards 成功交付时原子写入 orders.delivered_at 供质保与快照使用', async () => {
    const orderNo = 'ORD-W109-DELIVERED-AT-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'W109 上游履约商品',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 39.9,
      totalAmount: 39.9,
      contactEmail: 'buyer1@example.com',
      status: 'upstream_pending',
      productOwnerAgentId: 0,
      deliveredAt: null,
    });

    const res = await finalizeOrderDeliveryWithCards(ctx.env, {
      localOrderNo: orderNo,
      cards: ['REAL-CARD-W109-TS-001'],
      upstreamSourceId: sourceId,
      upstreamOrderNo: 'UP-W109-TS-001',
      upstreamCostTotal: 18,
      originUrl: 'https://shop.example.com',
    });
    expect(res.ok).toBe(true);
    expect(res.alreadyDelivered).toBeUndefined();

    const [row] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
    expect(row?.status).toBe('delivered');
    expect(row?.deliveredAt).toBeTruthy();
    expect(Number.isFinite(Date.parse(row?.deliveredAt || ''))).toBe(true);
  });

  it('2. retryLocalOrderProcurement 在途采购期间若原单已被其他路径交付，必须将多余新采购单转入 orphan 并返回 409', async () => {
    const orderNo = 'ORD-W109-RETRY-RACE-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'W109 上游履约商品',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 39.9,
      totalAmount: 39.9,
      contactEmail: 'buyer2@example.com',
      status: 'fulfillment_failed',
      productOwnerAgentId: 0,
    });

    // 模拟上游下单期间，管理员并发人工补发抢先完结了本地订单
    vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await manualFulfillLocalOrder(
        ctx.env,
        orderNo,
        { cards_text: 'MANUAL-WINNER-CARD-W109', upstream_cost: 15 },
        'https://shop.example.com'
      );
      return new Response(
        JSON.stringify({
          code: 200,
          status: 'succeeded',
          order_no: 'UP-W109-DUPLICATE-99',
          cards: ['UPSTREAM-ORPHAN-CARD-W109'],
          total_deducted: 18,
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await expect(
      retryLocalOrderProcurement(ctx.env, orderNo, sourceId, 'https://shop.example.com')
    ).rejects.toMatchObject({
      status: 409,
      message: '订单状态已变更，请人工核对本次采购',
    });

    // 本地订单必须保留抢先人工补发的凭证，不可被覆盖
    const [ord] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
    expect(ord?.status).toBe('delivered');
    expect(ord?.deliveredAt).toBeTruthy();
    const plain = await readDeliveryPayload(ctx.env, orderNo, ord?.deliveredPayload || '');
    expect(plain).toBe('MANUAL-WINNER-CARD-W109');

    // 新产生的多余上游采购记录必须被原子封存为 orphan
    const [upRow] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.localOrderNo, orderNo))
      .limit(1);
    expect(upRow?.status).toBe('orphan');
    expect(upRow?.upstreamOrderNo).toBe('UP-W109-DUPLICATE-99');
    expect(upRow?.errorMessage).toContain('已被其他采购尝试或人工补发交付');
  });

  it('3. manualFulfillLocalOrder 并发落库竞态败北时拒绝返回 200 且严禁写入虚假人工补发审计日志', async () => {
    const orderNo = 'ORD-W109-MANUAL-RACE-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'W109 上游履约商品',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 39.9,
      totalAmount: 39.9,
      contactEmail: 'buyer3@example.com',
      status: 'fulfillment_failed',
      productOwnerAgentId: 0,
    });

    const actorA = {
      actorUserId: 1,
      actorEmail: 'admin-a@example.com',
      actorRole: 'admin',
      ip: '127.0.0.1',
      userAgent: 'vitest',
      requestId: 'req-w109-a',
    };
    const actorB = {
      actorUserId: 2,
      actorEmail: 'admin-b@example.com',
      actorRole: 'admin',
      ip: '127.0.0.1',
      userAgent: 'vitest',
      requestId: 'req-w109-b',
    };

    const [resA, resB] = await Promise.allSettled([
      manualFulfillLocalOrder(
        ctx.env,
        orderNo,
        { cards_text: 'MANUAL-CARD-A-W109', upstream_cost: 12 },
        'https://shop.example.com',
        actorA
      ),
      manualFulfillLocalOrder(
        ctx.env,
        orderNo,
        { cards_text: 'MANUAL-CARD-B-W109', upstream_cost: 14 },
        'https://shop.example.com',
        actorB
      ),
    ]);

    const fulfilled = [resA, resB].filter((r) => r.status === 'fulfilled');
    const rejected = [resA, resB].filter((r) => r.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    if (rejected[0]?.status === 'rejected') {
      expect(rejected[0].reason).toMatchObject({
        status: 409,
        message: '订单状态已变更，无法完成人工补发',
      });
    }

    const audits = await ctx.db.select().from(adminAuditLogs).where(eq(adminAuditLogs.targetId, orderNo));
    expect(audits).toHaveLength(1);
    expect(audits[0]?.action).toBe('order.upstream_manual_fulfill');
  });

  it('4. 上游异步失败 Webhook 携带 message 字段时准确透传错误原因至采购单与本地订单', async () => {
    const orderNo = 'ORD-W109-FAIL-MSG-01';
    const outTradeNo = `${orderNo}-A1`;
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'W109 上游履约商品',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 39.9,
      totalAmount: 39.9,
      contactEmail: 'buyer4@example.com',
      status: 'upstream_pending',
      productOwnerAgentId: 0,
    });
    const [upRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: outTradeNo,
        sourceId,
        sourceName: 'W109 真实上游货源',
        productId,
        specId: 'default',
        upstreamItemId: 'SKU-W109-01',
        upstreamSpecId: 'default',
        quantity: 1,
        upstreamCost: 18,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const ts = Math.floor(Date.now() / 1000);
    const bodyPayload: Record<string, unknown> = {
      out_trade_no: outTradeNo,
      trade_no: 'UP-W109-FAIL-404',
      code: 500,
      status: 'failed',
      message: 'Upstream SKU depleted temporarily',
      timestamp: ts,
      nonce: 'w109-nonce-fail-01',
    };
    const sig = await signUpstreamParams('hmac_sha256', bodyPayload, whSecret);
    bodyPayload.sign = sig;

    const whRes = await processUpstreamWebhook(
      ctx.env,
      sourceId,
      bodyPayload,
      new Headers({ 'content-type': 'application/json' }),
      'https://shop.example.com'
    );
    expect(whRes.status).toBe(200);
    expect(whRes.body.status).toBe('failed');

    const [updatedUp] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, upRow.id))
      .limit(1);
    expect(updatedUp?.status).toBe('failed');
    expect(updatedUp?.errorMessage).toBe('Upstream SKU depleted temporarily');

    const [updatedOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).limit(1);
    expect(updatedOrd?.status).toBe('fulfillment_failed');
    expect(updatedOrd?.upstreamError).toBe('Upstream SKU depleted temporarily');
  });
});
