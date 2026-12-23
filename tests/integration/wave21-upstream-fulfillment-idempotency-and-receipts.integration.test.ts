import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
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
import { pollSingleUpstreamOrder } from '../../worker/domains/upstream/upstream.fulfillment.service';
import { getByPath, signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { readDeliveryPayload, readStoredCredential } from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 21：上游供应链履约幂等、签名回执防错配、迟到孤儿卡密封存与原型链隔离对抗', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function seedProduct(appCtx: TestAppContext) {
    const [grp] = await appCtx.db
      .insert(categoryGroups)
      .values({ slug: 'w21-grp', name: 'Wave21 分组', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w21-cat', name: 'Wave21 分类', sortOrder: 1 })
      .returning();
    const [prod] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w21-prod',
        title: 'Wave21 上游直采商品',
        basePrice: 120,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 120 }]),
        isActive: 1,
      })
      .returning();
    return prod;
  }

  it('1. 上游 Webhook 128KB 请求体上限防 DoS、迟到竞争尝试转 orphan 封存不丢卡且不覆盖已交付订单', async () => {
    ctx = createTestApp();
    const adminHeaders = await ctx.adminHeaders();
    const prod = await seedProduct(ctx);
    const whSecret = 'w21_wh_secret_strict_2026';

    const srcRes = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Wave21 异步源',
        adapter_type: 'mock_sandbox',
        sandbox_mode: 'always_async',
        webhook_secret: whSecret,
      }),
    });
    expect(srcRes.status).toBe(200);
    const sourceId = srcRes.data.id;

    // 超大请求体 (> 128 KB) 须在验签前直接 400 拒绝
    const hugeBody = JSON.stringify({ out_trade_no: 'ORD-HUGE', pad: 'x'.repeat(130 * 1024) });
    const hugeRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: hugeBody,
    });
    expect(hugeRes.status).toBe(400);

    // 本地订单已由尝试 #2 交付；尝试 #1 仍停留在 timeout_unknown
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W21-COMPETE-1',
      publicOrderNo: 'AHQ-W21-COMPETE-1',
      contactEmail: 'compete@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'balance',
      status: 'delivered',
      fulfillmentSource: 'upstream',
      upstreamSourceId: sourceId,
      upstreamOrderNo: 'UP-WIN-2',
      upstreamStatus: 'delivered',
      deliveredPayload: 'WINNING-CARD-2',
    });

    const [attempt1] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'AH-W21-COMPETE-1',
        attemptNo: 1,
        idempotencyOutTradeNo: 'AH-W21-COMPETE-1-A1',
        sourceId,
        sourceName: 'Wave21 异步源',
        productId: prod.id,
        specId: 'std',
        upstreamItemId: 'SKU-W21',
        quantity: 1,
        upstreamCost: 60,
        status: 'timeout_unknown',
        purpose: 'order_fulfill',
      })
      .returning();

    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: 'AH-W21-COMPETE-1',
      attemptNo: 2,
      idempotencyOutTradeNo: 'AH-W21-COMPETE-1-A2',
      sourceId,
      sourceName: 'Wave21 异步源',
      productId: prod.id,
      specId: 'std',
      upstreamItemId: 'SKU-W21',
      quantity: 1,
      upstreamOrderNo: 'UP-WIN-2',
      upstreamCost: 60,
      status: 'succeeded',
      purpose: 'order_fulfill',
    });

    // 尝试 #1 迟到携带额外卡密回调：须转为 orphan 封存卡密，原订单交付内容不变
    const freshTs = String(Math.floor(Date.now() / 1000));
    const latePayload: Record<string, unknown> = {
      out_trade_no: 'AH-W21-COMPETE-1-A1',
      trade_no: 'UP-LATE-1',
      status: 'succeeded',
      cards: ['LATE-ORPHAN-CARD-A1'],
      cost: 60,
      timestamp: freshTs,
    };
    latePayload.sign = await signUpstreamParams('hmac_sha256', latePayload, whSecret);

    const lateRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `/api/webhooks/upstream/${sourceId}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(latePayload),
      }
    );
    expect(lateRes.status).toBe(200);
    expect(lateRes.data.status).toBe('orphan');

    const [a1After] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, attempt1.id));
    expect(a1After.status).toBe('orphan');
    expect(a1After.errorMessage).toContain('orphan');
    const sealedCards = await readStoredCredential(
      ctx.env,
      a1After.cardsJson,
      `upstream-cards:${attempt1.id}`
    );
    expect(JSON.parse(sealedCards)).toEqual(['LATE-ORPHAN-CARD-A1']);

    const [ordAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W21-COMPETE-1'));
    expect(ordAfter.deliveredPayload).toBe('WINNING-CARD-2');
  });

  it('2. 上游单号冲突 409 拦截、部分/重复卡密保留诊断、自定义 response_mapping 路径与真实源演示卡密拦截', async () => {
    ctx = createTestApp();
    const prod = await seedProduct(ctx);
    const whSecret = 'w21_real_source_secret_8899';

    // 构造真实协议源（非 mock_sandbox），配置自定义 response_mapping 路径
    const [realSrc] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'Wave21 真实协议源',
        adapterType: 'generic_json',
        baseUrl: 'https://supplier.example.test/api/items',
        orderUrl: 'https://supplier.example.test/api/order',
        authMode: 'hmac_sha256',
        webhookSecretEnc: await encryptSecret(ctx.env, whSecret),
        responseMappingJson: JSON.stringify({
          order_no_path: 'meta.up_no',
          cards_path: 'meta.items',
          status_path: 'meta.state',
          cost_path: 'meta.fee',
        }),
        status: 'active',
      })
      .returning();

    const [binding] = await ctx.db
      .insert(productUpstreamBindings)
      .values({
        productId: prod.id,
        specId: 'std',
        sourceId: realSrc.id,
        upstreamItemId: 'REAL-SKU-1',
        fulfillmentMode: 'upstream_only',
        priority: 1,
        cachedCost: 55,
        cachedStock: 10,
        isEnabled: 1,
      })
      .returning();

    // 订单 A：数量 2，已绑定 upstreamOrderNo='UP-BOUND-100'
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W21-REAL-1',
      publicOrderNo: 'AHQ-W21-REAL-1',
      contactEmail: 'real1@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 2,
      unitPrice: 120,
      totalAmount: 240,
      paymentMethod: 'epay',
      status: 'upstream_pending',
    });

    const [upA] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'AH-W21-REAL-1',
        attemptNo: 1,
        idempotencyOutTradeNo: 'AH-W21-REAL-1-A1',
        sourceId: realSrc.id,
        sourceName: realSrc.name,
        bindingId: binding.id,
        productId: prod.id,
        specId: 'std',
        upstreamItemId: 'REAL-SKU-1',
        quantity: 2,
        upstreamOrderNo: 'UP-BOUND-100',
        upstreamCost: 110,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const freshTs = String(Math.floor(Date.now() / 1000));

    // 上游单号冲突（已绑定 UP-BOUND-100，回调传 UP-OTHER-999）-> 409 拦截
    const mismatchPayload: Record<string, unknown> = {
      out_trade_no: 'AH-W21-REAL-1-A1',
      meta: { up_no: 'UP-OTHER-999', state: 'completed', fee: 110, items: ['C1', 'C2'] },
      timestamp: freshTs,
    };
    mismatchPayload.sign = await signUpstreamParams('hmac_sha256', mismatchPayload, whSecret);
    const mismatchRes = await ctx.request(`/api/webhooks/upstream/${realSrc.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(mismatchPayload),
    });
    expect(mismatchRes.status).toBe(409);

    // 数量不足/重复凭证（需 2 件，收到 2 件相同卡密）-> 保持 pending 且落库 errorMessage 诊断
    const dupCardsPayload: Record<string, unknown> = {
      out_trade_no: 'AH-W21-REAL-1-A1',
      meta: { up_no: 'UP-BOUND-100', state: 'completed', fee: 110, items: ['SAME-CARD', 'SAME-CARD'] },
      timestamp: freshTs,
    };
    dupCardsPayload.sign = await signUpstreamParams('hmac_sha256', dupCardsPayload, whSecret);
    const dupCardsRes = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${realSrc.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(dupCardsPayload),
    });
    expect(dupCardsRes.status).toBe(200);
    expect(dupCardsRes.data.status).toBe('pending');
    const [upADiag] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upA.id));
    expect(upADiag.status).toBe('pending');
    expect(upADiag.errorMessage).toContain('不满足采购件数');

    // 自定义 response_mapping 路径正常交付（status_path / cost_path / cards_path / order_no_path 均生效）
    const okPayload: Record<string, unknown> = {
      idempotency_key: 'AH-W21-REAL-1-A1',
      meta: {
        up_no: 'UP-BOUND-100',
        state: 'completed',
        fee: 108.5,
        items: ['REAL-CARD-01', 'REAL-CARD-02'],
      },
      timestamp: freshTs,
    };
    okPayload.sign = await signUpstreamParams('hmac_sha256', okPayload, whSecret);
    const okRes = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${realSrc.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(okPayload),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.data.status).toBe('delivered');
    const [ordA] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W21-REAL-1'));
    expect(ordA.status).toBe('delivered');
    expect(ordA.upstreamCostTotal).toBe(108.5);
    expect(await readDeliveryPayload(ctx.env, ordA.orderNo, ordA.deliveredPayload)).toBe(
      'REAL-CARD-01\nREAL-CARD-02'
    );

    // 真实上游源返回内置演示样例卡密 -> 拦截交付并封存为 orphan
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W21-SAMPLE-BLOCK',
      publicOrderNo: 'AHQ-W21-SAMPLE-BLOCK',
      contactEmail: 'real2@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'epay',
      status: 'upstream_pending',
    });
    const [upSample] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'AH-W21-SAMPLE-BLOCK',
        attemptNo: 1,
        idempotencyOutTradeNo: 'AH-W21-SAMPLE-BLOCK-A1',
        sourceId: realSrc.id,
        sourceName: realSrc.name,
        productId: prod.id,
        specId: 'std',
        upstreamItemId: 'REAL-SKU-1',
        quantity: 1,
        upstreamCost: 55,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const samplePayload: Record<string, unknown> = {
      out_trade_no: 'AH-W21-SAMPLE-BLOCK-A1',
      meta: {
        up_no: 'UP-SAMPLE-1',
        state: 'completed',
        fee: 55,
        items: ['vip.demo@accthub.mail----Pass!1234----2FA:JBSWY3DPEHPK3PXP'],
      },
      timestamp: freshTs,
    };
    samplePayload.sign = await signUpstreamParams('hmac_sha256', samplePayload, whSecret);
    const sampleRes = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${realSrc.id}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(samplePayload),
    });
    expect(sampleRes.status).toBe(200);
    expect(sampleRes.data.status).toBe('orphan');
    const [upSampleAfter] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.id, upSample.id));
    expect(upSampleAfter.status).toBe('orphan');
    const [ordSampleAfter] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, 'AH-W21-SAMPLE-BLOCK'));
    expect(ordSampleAfter.status).toBe('upstream_pending');
  });

  it('3. getByPath 原型链隔离、manual-fulfill HTTP 审计留痕与 pollSingleUpstreamOrder 自愈 fulfillment_failed 订单', async () => {
    ctx = createTestApp();
    const adminHeaders = await ctx.adminHeaders();
    const prod = await seedProduct(ctx);

    // getByPath 须阻断 __proto__ / constructor / prototype / 继承方法
    const sample = { data: { ok: true } };
    expect(getByPath(sample, 'data.ok')).toBe(true);
    expect(getByPath(sample, '__proto__')).toBeUndefined();
    expect(getByPath(sample, 'constructor.prototype')).toBeUndefined();
    expect(getByPath(sample, 'data.toString')).toBeUndefined();

    // HTTP POST /api/admin/upstreams/local-orders/:orderNo/manual-fulfill 须写入不可变审计日志
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W21-MANUAL-1',
      publicOrderNo: 'AHQ-W21-MANUAL-1',
      contactEmail: 'manual@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'epay',
      status: 'fulfillment_failed',
    });

    const manualRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      '/api/admin/upstreams/local-orders/AH-W21-MANUAL-1/manual-fulfill',
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          cards_text: 'MANUAL-REAL-KEY-2026',
          upstream_order_no: 'MAN-UP-01',
          upstream_cost: 42.5,
        }),
      }
    );
    expect(manualRes.status).toBe(200);
    expect(manualRes.data.status).toBe('delivered');

    const auditRows = await ctx.db
      .select()
      .from(adminAuditLogs)
      .where(eq(adminAuditLogs.action, 'order.upstream_manual_fulfill'));
    expect(auditRows.some((r) => r.targetId === 'AH-W21-MANUAL-1')).toBe(true);

    // pollSingleUpstreamOrder 遇到已 succeeded 的上游采购单与 fulfillment_failed 本地单时自动自愈交付
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({ name: '自愈源', adapterType: 'mock_sandbox', status: 'active' })
      .returning();
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W21-HEAL-1',
      publicOrderNo: 'AHQ-W21-HEAL-1',
      contactEmail: 'heal@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'epay',
      status: 'fulfillment_failed',
    });
    const [healedUp] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'AH-W21-HEAL-1',
        attemptNo: 1,
        idempotencyOutTradeNo: 'AH-W21-HEAL-1-A1',
        sourceId: src.id,
        sourceName: src.name,
        productId: prod.id,
        specId: 'std',
        upstreamItemId: 'SKU-HEAL',
        quantity: 1,
        upstreamOrderNo: 'UP-HEAL-01',
        upstreamCost: 50,
        status: 'succeeded',
        purpose: 'order_fulfill',
      })
      .returning();
    await ctx.db
      .update(upstreamOrders)
      .set({
        cardsJson: await encryptSecret(
          ctx.env,
          JSON.stringify(['HEALED-CARD-99']),
          `upstream-cards:${healedUp.id}`
        ),
      })
      .where(eq(upstreamOrders.id, healedUp.id));

    await pollSingleUpstreamOrder(ctx.env, healedUp.id, 'https://accthub.test');
    const [healedOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W21-HEAL-1'));
    expect(healedOrd.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, healedOrd.orderNo, healedOrd.deliveredPayload)).toBe(
      'HEALED-CARD-99'
    );
  });
});
