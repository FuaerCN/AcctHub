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
import {
  executeUpstreamProcurement,
  pollSingleUpstreamOrder,
} from '../../worker/domains/upstream/upstream.fulfillment.service';
import { claimUpstreamOrderRepo } from '../../worker/domains/upstream/upstream.orders.repo';
import { pullUpstreamCardsToLocalStock } from '../../worker/domains/upstream/upstream.recovery.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { readStoredCredential } from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 52：上游单活采购原子 DB 守卫、同步/预拉单号冲突隔离、多签名冲突拦截与空串非遮蔽提取', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const upstreamWebhookSecret = 'w52_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w52-group', name: 'Wave52 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w52-cat', name: 'Wave52 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w52-upstream-prod',
        title: 'Wave52 Upstream Product',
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
        name: 'Wave52 Live Supplier',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w52.example.test/api/catalog',
        orderUrl: 'https://supplier-w52.example.test/api/order',
        queryOrderUrl: 'https://supplier-w52.example.test/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w52_api_key'),
        apiSecretEnc: await encryptSecret(ctx.env, 'w52_api_secret'),
        webhookSecretEnc: await encryptSecret(ctx.env, upstreamWebhookSecret),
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
        upstreamItemId: 'SUP-ITEM-W52',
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

  async function seedLocalOrder(orderNo: string, status = 'fulfillment_failed') {
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: `PUB-${orderNo}`,
      productId,
      productTitle: 'Wave52 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      contactEmail: 'buyer-w52@example.test',
      paymentMethod: 'balance',
      status,
      fulfillmentSource: 'upstream',
    });
  }

  it('1. claimUpstreamOrderRepo 在 SQL 原子层阻断已有 pending/timeout_unknown/orphan/succeeded 订单重复领取新采购单', async () => {
    const orderNo = 'ORD-W52-ATOMIC-CLAIM-1';
    await seedLocalOrder(orderNo, 'fulfillment_failed');

    // 先插入一条已失败的历史尝试 A1，此时应允许领取 A2
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: orderNo,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderNo}-A1`,
      sourceId,
      sourceName: 'Wave52 Live Supplier',
      bindingId,
      productId,
      specId: 'default',
      upstreamItemId: 'SUP-ITEM-W52',
      quantity: 1,
      upstreamCost: 40,
      status: 'failed',
      purpose: 'order_fulfill',
    });

    const a2Id = await claimUpstreamOrderRepo(ctx.db, {
      localOrderNo: orderNo,
      attemptNo: 2,
      idempotencyOutTradeNo: `${orderNo}-A2`,
      sourceId,
      sourceName: 'Wave52 Live Supplier',
      bindingId,
      productId,
      specId: 'default',
      upstreamItemId: 'SUP-ITEM-W52',
      quantity: 1,
      upstreamCost: 40,
      status: 'pending',
      purpose: 'manual_retry',
    });
    expect(a2Id).toBeGreaterThan(0);
    if (!a2Id) throw new Error('expected a2Id');

    // 针对 pending / timeout_unknown / orphan / succeeded 四种阻断态逐一验证：即使换全新幂等号 A3..A6 仍被 DB 原子拦截
    for (const [idx, blockingStatus] of (
      ['pending', 'timeout_unknown', 'orphan', 'succeeded'] as const
    ).entries()) {
      await ctx.db.update(upstreamOrders).set({ status: blockingStatus }).where(eq(upstreamOrders.id, a2Id));

      const dupClaimId = await claimUpstreamOrderRepo(ctx.db, {
        localOrderNo: orderNo,
        attemptNo: 3 + idx,
        idempotencyOutTradeNo: `${orderNo}-A${3 + idx}`,
        sourceId,
        sourceName: 'Wave52 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W52',
        quantity: 1,
        upstreamCost: 40,
        status: 'pending',
        purpose: 'manual_retry',
      });
      expect(dupClaimId).toBeUndefined();
    }
  });

  it('2. 同步采购与预拉囤货遇到同源已占用 upstreamOrderNo 时立即封存为 orphan，绝不交付或入库重放卡密', async () => {
    const orderA = 'ORD-W52-SYNC-A';
    const orderB = 'ORD-W52-SYNC-B';
    await seedLocalOrder(orderA, 'delivered');
    await seedLocalOrder(orderB, 'paid');

    // 先为订单 A 绑定同源上游单号 SUP-DUP-9001
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: orderA,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderA}-A1`,
      sourceId,
      sourceName: 'Wave52 Live Supplier',
      bindingId,
      productId,
      specId: 'default',
      upstreamItemId: 'SUP-ITEM-W52',
      quantity: 1,
      upstreamOrderNo: 'SUP-DUP-9001',
      upstreamCost: 40,
      status: 'succeeded',
      purpose: 'order_fulfill',
    });

    // 模拟上游对订单 B 同步下单误返回已属于订单 A 的 SUP-DUP-9001 及旧卡密
    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({
          code: 200,
          order_no: '',
          data: {
            trade_no: 'SUP-DUP-9001',
            cards: ['REPLAYED-CARD-FOR-A'],
            status: 'delivered',
            total_deducted: 40,
          },
        })
      )
      .mockResolvedValueOnce(
        Response.json({
          code: 200,
          order_no: 'SUP-DUP-9001',
          cards: ['REPLAYED-RESTOCK-CARD'],
          status: 'delivered',
          total_deducted: 40,
        })
      );

    const outcome = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: orderB,
      productId,
      specId: 'default',
      quantity: 1,
      contactEmail: 'buyer-b@example.test',
      originUrl: 'https://shop.example.test',
      purpose: 'order_fulfill',
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.cards).toEqual([]);
    expect(outcome.errorMessage).toContain('已被同源其他采购记录占用');
    expect(outcome.upstreamOrderRowId).toBeGreaterThan(0);
    const rowBId = outcome.upstreamOrderRowId ?? 0;

    const [rowB] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, rowBId));
    expect(rowB.status).toBe('orphan');
    expect(rowB.upstreamOrderNo).toBe('');

    // 预拉囤货同样遇到冲突单号 SUP-DUP-9001：抛出异常并转 orphan，本地 product_cards 0 入库
    await expect(
      pullUpstreamCardsToLocalStock(ctx.env, {
        bindingId,
        quantity: 1,
        originUrl: 'https://shop.example.test',
      })
    ).rejects.toThrow(/已被同源其他采购记录占用/);

    const stocked = await ctx.db.select().from(productCards).where(eq(productCards.productId, productId));
    expect(stocked).toHaveLength(0);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('3. Webhook 多签名字段冲突拦截，且顶层空串 sign/out_trade_no/trade_no/cards 不得遮蔽真实头签名与嵌套 data.* 字段', async () => {
    const orderOk = 'ORD-W52-WH-OK';
    const orderConflict = 'ORD-W52-WH-CONFLICT';
    await seedLocalOrder(orderOk, 'upstream_pending');
    await seedLocalOrder(orderConflict, 'upstream_pending');

    const [upOk] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderOk,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderOk}-A1`,
        sourceId,
        sourceName: 'Wave52 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W52',
        quantity: 1,
        upstreamCost: 40,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: orderConflict,
      attemptNo: 1,
      idempotencyOutTradeNo: `${orderConflict}-A1`,
      sourceId,
      sourceName: 'Wave52 Live Supplier',
      bindingId,
      productId,
      specId: 'default',
      upstreamItemId: 'SUP-ITEM-W52',
      quantity: 1,
      upstreamCost: 40,
      status: 'pending',
      purpose: 'order_fulfill',
    });

    const nowSec = Math.floor(Date.now() / 1000);

    // 3a. body.sign 与 X-Webhook-Signature 携带不同签名 -> 401 拒绝
    const conflictPayload = {
      out_trade_no: `${orderOk}-A1`,
      trade_no: 'SUP-W52-OK-1',
      status: 'delivered',
      cards: ['W52-LIVE-CARD-001'],
      timestamp: nowSec,
    };
    const validSig = await signUpstreamParams('hmac_sha256', conflictPayload, upstreamWebhookSecret);
    const conflictRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': 'sha256=deadbeef00000000000000000000000000000000000000000000000000000000',
      },
      body: JSON.stringify({ ...conflictPayload, sign: validSig }),
    });
    expect(conflictRes.status).toBe(401);
    const conflictJson = (await conflictRes.json()) as { error: string };
    expect(conflictJson.error).toContain('不一致的签名字段');

    // 3b. body.sign="" + 顶层空串 out_trade_no/trade_no/cards + 合法 X-Webhook-Signature -> 穿透空串成功提取 data.* 并交付
    const nestedPayload = {
      sign: '',
      out_trade_no: '',
      trade_no: '',
      cards: '',
      status: '',
      data: {
        out_trade_no: `${orderOk}-A1`,
        trade_no: 'SUP-W52-OK-1',
        status: 'delivered',
        cards: ['W52-LIVE-CARD-001'],
      },
      timestamp: nowSec,
    };
    const nestedSig = await signUpstreamParams('hmac_sha256', nestedPayload, upstreamWebhookSecret);
    const nestedRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': `sha256=${nestedSig}`,
      },
      body: JSON.stringify(nestedPayload),
    });
    expect(nestedRes.status).toBe(200);
    const nestedJson = (await nestedRes.json()) as { status: string };
    expect(nestedJson.status).toBe('delivered');

    const [settledOk] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOk.id));
    expect(settledOk.status).toBe('succeeded');
    expect(settledOk.upstreamOrderNo).toBe('SUP-W52-OK-1');

    // 3c. 攻击者企图通过顶层 trade_no: "" 遮蔽 data.trade_no 复用 SUP-W52-OK-1 给另一订单 -> 穿透空串后触发 409 拦截
    const spoofPayload = {
      out_trade_no: `${orderConflict}-A1`,
      trade_no: '',
      data: {
        trade_no: 'SUP-W52-OK-1',
        cards: ['W52-SPOOF-CARD-999'],
        status: 'delivered',
      },
      timestamp: nowSec,
    };
    const spoofSig = await signUpstreamParams('hmac_sha256', spoofPayload, upstreamWebhookSecret);
    const spoofRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Signature': `sha256=${spoofSig}`,
      },
      body: JSON.stringify(spoofPayload),
    });
    expect(spoofRes.status).toBe(409);
  });

  it('4. 主动轮询查单支持顶层空串非遮蔽提取并持久化加密 rawResponseJson 审计留痕', async () => {
    const orderNo = 'ORD-W52-POLL-AUDIT';
    await seedLocalOrder(orderNo, 'upstream_pending');

    const [upRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId,
        sourceName: 'Wave52 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W52',
        quantity: 1,
        upstreamCost: 40,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      Response.json({
        order_no: '',
        status: '',
        cards: '',
        data: {
          trade_no: 'SUP-W52-POLL-777',
          status: 'delivered',
          cards: ['W52-POLLED-CARD-777'],
          cost: 38.5,
        },
        audit_trace_id: 'trace-w52-poll-001',
      })
    );

    const pollRes = await pollSingleUpstreamOrder(ctx.env, upRow.id, 'https://shop.example.test');
    expect(pollRes.status).toBe('succeeded');
    expect(pollRes.cards).toEqual(['W52-POLLED-CARD-777']);

    const [updated] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upRow.id));
    expect(updated.status).toBe('succeeded');
    expect(updated.upstreamOrderNo).toBe('SUP-W52-POLL-777');
    expect(updated.rawResponseJson).toBeTruthy();

    const decryptedRaw = await readStoredCredential(
      ctx.env,
      updated.rawResponseJson,
      `upstream-response:${upRow.id}`
    );
    expect(decryptedRaw).toContain('trace-w52-poll-001');
  });
});
