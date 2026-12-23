import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orderRefunds,
  orders,
  productCards,
  products,
  productUpstreamBindings,
  upstreamItems,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { prepareInventoryCredentials } from '../../worker/domains/catalog/inventory-credentials.repo';
import {
  fetchUpstreamBalance,
  verifyAndParseUpstreamWebhook,
} from '../../worker/domains/upstream/upstream.catalog.adapter';
import { placeUpstreamOrder } from '../../worker/domains/upstream/upstream.order.adapter';
import { pollSingleUpstreamOrder } from '../../worker/domains/upstream/upstream.poll.service';
import { pullUpstreamCardsToLocalStock } from '../../worker/domains/upstream/upstream.recovery.service';
import { findUpstreamSourceById } from '../../worker/domains/upstream/upstream.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { syncUpstreamSource } from '../../worker/domains/upstream/upstream.sync.service';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 87：上游供应链目录/余额业务错误防误下架与零值污染、预拉重复凭证冲突隔离与查单恢复交付冲突封存', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  let bindingId: number;
  const webhookSecret = 'w87_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w87-group', name: 'Wave87 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w87-cat', name: 'Wave87 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w87-upstream-prod',
        title: 'Wave87 Upstream Product',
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
        name: 'Wave87 Live Supplier',
        adapterType: 'accthub_v1',
        baseUrl: 'https://supplier-w87.example.test/api/catalog',
        orderUrl: 'https://supplier-w87.example.test/api/order',
        queryOrderUrl: 'https://supplier-w87.example.test/api/query',
        balanceUrl: 'https://supplier-w87.example.test/api/balance',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w87_api_key'),
        apiSecretEnc: await encryptSecret(ctx.env, 'w87_api_secret'),
        webhookSecretEnc: await encryptSecret(ctx.env, webhookSecret),
        status: 'active',
        cachedBalance: 3600,
      })
      .returning({ id: upstreamSources.id });
    sourceId = src.id;

    const [binding] = await ctx.db
      .insert(productUpstreamBindings)
      .values({
        productId,
        specId: 'default',
        sourceId,
        upstreamItemId: 'SUP-ITEM-W87',
        upstreamSpecId: 'default',
        fulfillmentMode: 'upstream_only',
        routingStrategy: 'priority',
        priority: 1,
        cachedCost: 35,
        cachedStock: 40,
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

  it('1. 上游目录 HTTP 200 返回业务错误码时必须中止同步，严禁把已采集在售商品批量误判为缺货下架', async () => {
    await ctx.db.insert(upstreamItems).values({
      sourceId,
      upstreamItemId: 'SUP-ITEM-W87',
      rawTitle: 'Wave87 Collected SKU',
      rawCategory: 'AI',
      rawPrice: 35,
      rawStock: 20,
      rawStatus: 'active',
      collectStatus: 'collected',
      localProductId: productId,
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 401, msg: '签名已过期', products: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    await expect(syncUpstreamSource(ctx.env, sourceId, 'manual')).rejects.toThrow(/签名已过期/);

    const [itemAfter] = await ctx.db
      .select()
      .from(upstreamItems)
      .where(eq(upstreamItems.upstreamItemId, 'SUP-ITEM-W87'));
    expect(itemAfter.rawStatus).toBe('active');
    expect(itemAfter.rawStock).toBe(20);
  });

  it('2. 下单/余额/回调响应中 null 或空串金额字段不得将 cached_balance 误清零，亦不得遮蔽嵌套真实扣费', async () => {
    const source = await findUpstreamSourceById(ctx.db, sourceId);
    if (!source) throw new Error('expected source');

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    // 2a. 下单成功但 data.balance 为 null、顶层 total_deducted 为空串 "" 而 data.cost 为 38.6
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          order_no: 'UP-W87-NULL-BAL',
          total_deducted: '',
          cards: ['W87-REAL-KEY-1001'],
          data: { balance: null, cost: '38.60' },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const orderRes = await placeUpstreamOrder(ctx.env, source, {
      upstreamItemId: 'SUP-ITEM-W87',
      quantity: 1,
      outTradeNo: 'ORD-W87-BAL-A1',
      unitCostHint: 35,
    });
    expect(orderRes.status).toBe('succeeded');
    expect(orderRes.actualCost).toBe(38.6);

    const afterOrderSrc = await findUpstreamSourceById(ctx.db, sourceId);
    expect(afterOrderSrc?.cached_balance).toBe(3600);

    // 2b. 余额查询返回 HTTP 200 业务错误或空串余额时，保留原 cached_balance 3600
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ code: 500, msg: '上游维护中', balance: 0 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    if (!afterOrderSrc) throw new Error('expected source');
    const balErr = await fetchUpstreamBalance(ctx.env, afterOrderSrc);
    expect(balErr.balance).toBe(3600);
    expect(balErr.error).toContain('上游维护中');

    // 2c. Webhook 顶层 cost 为 "" 时穿透提取 data.cost
    const nowSec = Math.floor(Date.now() / 1000);
    const whPayload: Record<string, unknown> = {
      out_trade_no: 'ORD-W87-WH-COST',
      order_no: 'UP-W87-WH-COST',
      status: 'completed',
      cost: '',
      data: { cost: 41.25 },
      cards: ['W87-WH-CARD-01'],
      timestamp: nowSec,
    };
    const sig = await signUpstreamParams('hmac_sha256', whPayload, webhookSecret);
    const parsedWh = await verifyAndParseUpstreamWebhook(
      ctx.env,
      source,
      { ...whPayload, sign: sig },
      new Headers()
    );
    expect(parsedWh.verified).toBe(true);
    expect(parsedWh.actualCost).toBe(41.25);
  });

  it('3. 预拉囤货全批次命中历史重复指纹时必须转存 orphan 拦截，部分去重时保留 succeeded 并写入去重留痕', async () => {
    const dupCard = 'W87-DUP-STOCKED-CRED-0001';
    const prep = await prepareInventoryCredentials(ctx.env, productId, [dupCard]);
    await ctx.db.insert(productCards).values({
      productId,
      ownerAgentId: 0,
      specId: 'default',
      cardContent: prep.rows[0].content,
      credentialFingerprint: prep.rows[0].fingerprint,
      status: 'sold',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    // 3a. 全批次均为已售出历史重复卡密（新入库 0 件）-> 必须转 orphan 并抛错
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          order_no: 'UP-W87-PULL-ALL-DUP',
          total_deducted: 35,
          cards: [dupCard],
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
    ).rejects.toThrow(/全部与本地历史指纹重复/);

    const [allDupRow] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.upstreamOrderNo, 'UP-W87-PULL-ALL-DUP'));
    expect(allDupRow.status).toBe('orphan');
    expect(allDupRow.errorMessage).toContain('实际新入库 0 件');

    // 3b. 部分重复（1 旧 + 1 新）-> 入库 1 件、保持 succeeded 并记录去重台账说明
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          order_no: 'UP-W87-PULL-PARTIAL-DUP',
          total_deducted: 70,
          cards: [dupCard, 'W87-FRESH-STOCKED-CRED-0002'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const partial = await pullUpstreamCardsToLocalStock(ctx.env, {
      bindingId,
      quantity: 2,
      originUrl: 'https://shop.example.test',
    });
    expect(partial.status).toBe('succeeded');
    expect(partial.imported).toBe(1);

    const [partialRow] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.upstreamOrderNo, 'UP-W87-PULL-PARTIAL-DUP'));
    expect(partialRow.status).toBe('succeeded');
    expect(partialRow.errorMessage).toContain('跳过 1 件历史重复指纹');
  });

  it('4. 查单恢复已出卡 succeeded 采购单时若本地订单存在在途退款，必须原子降级为 orphan 防账实漂移', async () => {
    const orderNo = 'ORD-W87-POLL-RECOVER-RACE';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productOwnerAgentId: 0,
      specId: 'default',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      contactEmail: 'w87-race@example.test',
      status: 'upstream_pending',
      paymentMethod: 'balance',
      productTitle: 'Wave87 Upstream Product',
    });

    const [upRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId,
        sourceName: 'Wave87 Live Supplier',
        bindingId,
        productId,
        specId: 'default',
        upstreamItemId: 'SUP-ITEM-W87',
        quantity: 1,
        upstreamOrderNo: 'UP-W87-SUCCEEDED-STUCK',
        upstreamCost: 35,
        status: 'succeeded',
        purpose: 'order_fulfill',
      })
      .returning({ id: upstreamOrders.id });

    await ctx.db
      .update(upstreamOrders)
      .set({
        cardsJson: await encryptSecret(
          ctx.env,
          JSON.stringify(['W87-RECOVER-KEY-777']),
          `upstream-cards:${upRow.id}`
        ),
      })
      .where(eq(upstreamOrders.id, upRow.id));

    await ctx.db.insert(orderRefunds).values({
      orderNo,
      operationId: 'RFD-W87-INFLIGHT',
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

    const polled = await pollSingleUpstreamOrder(ctx.env, upRow.id, 'https://shop.example.test');
    expect(polled.status).toBe('orphan');

    const [afterUp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upRow.id));
    expect(afterUp.status).toBe('orphan');
    expect(afterUp.errorMessage).toContain('无法完成交付');
  });
});
