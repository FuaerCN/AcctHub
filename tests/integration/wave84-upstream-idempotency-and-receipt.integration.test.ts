import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orderRefunds,
  orders,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { retryLocalOrderProcurement } from '../../worker/domains/upstream/upstream.ops.service';
import { placeUpstreamOrder } from '../../worker/domains/upstream/upstream.order.adapter';
import { pollSingleUpstreamOrder } from '../../worker/domains/upstream/upstream.poll.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import type { UpstreamSourceRow } from '../../worker/domains/upstream/upstream.types';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 84：上游查单/回调业务错误码拦截、矛盾回执留痕、重试并发漂移告警与无密钥签名 fail-closed', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const webhookSecret = 'w84_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w84-group', name: 'Wave84 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w84-cat', name: 'Wave84 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w84-upstream-prod',
        title: 'Wave84 Upstream Product',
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
        name: 'Wave84 Live Supplier',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w84.example.test/api/catalog',
        orderUrl: 'https://supplier-w84.example.test/api/order',
        queryOrderUrl: 'https://supplier-w84.example.test/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w84_api_key'),
        apiSecretEnc: await encryptSecret(ctx.env, 'w84_api_secret'),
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
        upstreamItemId: 'SUP-ITEM-W84',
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

  async function seedOrder(orderNo: string, qty = 1, orderStatus = 'upstream_pending', withAttempt = true) {
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave84 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: qty,
      unitPrice: 100,
      totalAmount: 100 * qty,
      contactEmail: 'buyer-w84@example.test',
      status: orderStatus,
      fulfillmentSource: 'upstream',
      upstreamStatus: orderStatus === 'fulfillment_failed' ? 'failed' : 'pending',
    });

    if (!withAttempt) return null;
    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId,
        sourceName: 'Wave84 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W84',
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

  it('1. 查单返回业务错误码附带伪卡密时严禁交付，且重复/不足卡密留存明确诊断信息', async () => {
    const orderNoErr = 'ORD-W84-POLL-ERR-01';
    const upErr = await seedOrder(orderNoErr, 1);
    if (!upErr) throw new Error('expected seeded upstream order');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 500,
          msg: '风控拦截',
          data: { card_info: 'ERR_RISK_BLOCKED_TEXT' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const pollErr = await pollSingleUpstreamOrder(ctx.env, upErr.id, 'https://shop.example.test');
    expect(pollErr.status).toBe('pending');
    expect(pollErr.cards).toEqual([]);
    expect(pollErr.errorMessage).toContain('已拦截交付待人工核对');

    const [ordErr] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNoErr));
    expect(ordErr.status).toBe('upstream_pending');
    const [freshUpErr] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upErr.id));
    expect(freshUpErr.status).toBe('pending');
    expect(freshUpErr.retryCount).toBe(1);
    expect(freshUpErr.errorMessage).toContain('风控拦截');

    const orderNoDup = 'ORD-W84-POLL-DUP-02';
    const upDup = await seedOrder(orderNoDup, 2);
    if (!upDup) throw new Error('expected seeded upstream order');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          status: 'delivered',
          order_no: 'UP-W84-DUP-9002',
          cards: ['LIVE-W84-DUP-CARD', 'LIVE-W84-DUP-CARD'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const pollDup = await pollSingleUpstreamOrder(ctx.env, upDup.id, 'https://shop.example.test');
    expect(pollDup.status).toBe('pending');
    expect(pollDup.errorMessage).toContain('凭证数量或唯一性不满足采购件数');

    const [freshUpDup] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upDup.id));
    expect(freshUpDup.errorMessage).toContain('凭证数量或唯一性不满足采购件数');
    expect(freshUpDup.retryCount).toBe(1);
  });

  it('2. 签名 Webhook 遇到业务错误码+凭证或终态失败+凭证矛盾回执时拦截交付并留痕', async () => {
    const orderNo = 'ORD-W84-WH-CONFLICT-03';
    const upOrder = await seedOrder(orderNo, 1);
    if (!upOrder) throw new Error('expected seeded upstream order');
    const nowSec = Math.floor(Date.now() / 1000);

    // 2a. 业务错误码 code=500 且附带 card 文本 -> 拦截交付并落库错误留痕
    const errPayload = {
      code: 500,
      msg: '上游余额不足',
      out_trade_no: `${orderNo}-A1`,
      card: 'ERR_INSUFFICIENT_BALANCE',
      timestamp: nowSec,
    };
    const errSig = await signUpstreamParams('hmac_sha256', errPayload, webhookSecret);
    const errRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...errPayload, sign: errSig }),
    });
    expect(errRes.status).toBe(200);
    const errBody = (await errRes.json()) as { status: string; warning?: string };
    expect(errBody.status).toBe('pending');
    expect(errBody.warning).toContain('已拦截交付待人工核对');

    const [ordAfterErr] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ordAfterErr.status).toBe('upstream_pending');

    // 2b. 终态失败 status=refunded 且附带 cards -> 拦截交付并留痕
    const termPayload = {
      out_trade_no: `${orderNo}-A1`,
      trade_no: 'UP-W84-WH-9003',
      status: 'refunded',
      cards: ['LIVE-W84-CONTRADICT-CARD'],
      timestamp: nowSec,
    };
    const termSig = await signUpstreamParams('hmac_sha256', termPayload, webhookSecret);
    const termRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...termPayload, sign: termSig }),
    });
    expect(termRes.status).toBe(200);
    const termBody = (await termRes.json()) as { status: string; warning?: string };
    expect(termBody.status).toBe('pending');
    expect(termBody.warning).toContain('终态失败（refunded）但附带凭证');

    const [freshUp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(freshUp.status).toBe('pending');
    expect(freshUp.errorMessage).toContain('终态失败（refunded）但附带凭证');
    const [freshOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(freshOrd.status).toBe('upstream_pending');
  });

  it('3. 重试采购在途异步受理期间若本地订单并发退款，必须检测状态漂移并抛出 409 Conflict', async () => {
    const orderNo = 'ORD-W84-RETRY-DRIFT-04';
    await seedOrder(orderNo, 1, 'fulfillment_failed', false);

    vi.spyOn(globalThis, 'fetch').mockImplementationOnce(async () => {
      // 模拟在途上游下单请求期间，订单被并发写入进行中退款记录
      await ctx.db.insert(orderRefunds).values({
        orderNo,
        operationId: 'OP-W84-RACE-04',
        siteAgentId: 0,
        mode: 'automatic',
        route: 'wallet',
        status: 'pending',
        provider: 'wallet',
        originalPayment: 'balance',
        currency: 'CNY',
        amount: 100,
        amountCny: 100,
      });
      return new Response(
        JSON.stringify({
          code: 202,
          status: 'pending',
          order_no: 'UP-W84-DRIFT-9004',
        }),
        { status: 202, headers: { 'Content-Type': 'application/json' } }
      );
    });

    await expect(
      retryLocalOrderProcurement(ctx.env, orderNo, sourceId, 'https://shop.example.test')
    ).rejects.toThrow(/订单状态已变更，在途上游采购单已登记待查单核销/);

    const [freshOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(freshOrd.status).toBe('fulfillment_failed');
  });

  it('4. 签名认证模式缺少 API Secret/Key 时在发包前 fail-closed 拦截，零出站请求', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const brokenSource = {
      id: 999,
      name: 'NoSecret Supplier',
      adapter_type: 'accthub_v1',
      base_url: 'https://supplier-w84.example.test/api/catalog',
      order_url: 'https://supplier-w84.example.test/api/order',
      auth_mode: 'hmac_sha256',
      api_key: '',
      api_key_enc: '',
      api_secret_enc: '',
    } as UpstreamSourceRow;

    const res = await placeUpstreamOrder(ctx.env, brokenSource, {
      upstreamItemId: 'ITEM-NO-SECRET',
      quantity: 1,
      outTradeNo: 'ORD-W84-NOSEC-A1',
    });

    expect(res.status).toBe('failed');
    expect(res.errorMessage).toContain('缺少 API Secret / API Key');
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
