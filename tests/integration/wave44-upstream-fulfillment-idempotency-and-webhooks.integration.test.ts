import { translateApiErrorMessage } from '@shared/constants/error-codes';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orders,
  outboundWebhooks,
  products,
  productUpstreamBindings,
  upstreamOrders,
  upstreamSources,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { pollSingleUpstreamOrder } from '../../worker/domains/upstream/upstream.fulfillment.service';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import {
  computeWebhookHmacHex,
  resetInboundWebhookReplayCacheForTest,
} from '../../worker/domains/webhooks/webhooks.service';
import {
  outboundWebhookSecretScope,
  readDeliveryPayload,
  readStoredCredential,
  sealScopedVaultCredential,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 44：上游签名回执空串时间戳遮蔽阻断、多尝试路由与单号占用隔离、异步出站广播及入站销量/分润对齐', () => {
  let ctx: TestAppContext;
  let productId: number;
  let sourceId: number;
  const upstreamWebhookSecret = 'w44_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    resetInboundWebhookReplayCacheForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w44-group', name: 'Wave44 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w44-cat', name: 'Wave44 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w44-upstream-prod',
        title: 'Wave44 Upstream Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'auto_cards',
        deliveryType: 'card',
        salesCount: 0,
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W44 Real Supplier',
        adapterType: 'generic_json',
        baseUrl: 'https://supplier-w44.example.com/api',
        orderUrl: 'https://supplier-w44.example.com/api/order',
        queryOrderUrl: 'https://supplier-w44.example.com/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: await encryptSecret(ctx.env, 'w44_api_key'),
        webhookSecretEnc: await encryptSecret(ctx.env, upstreamWebhookSecret),
        status: 'active',
        cachedBalance: 1000,
      })
      .returning({ id: upstreamSources.id });
    sourceId = src.id;

    await ctx.db.insert(productUpstreamBindings).values({
      productId,
      specId: 'default',
      sourceId,
      upstreamItemId: 'ITEM-W44',
      upstreamSpecId: 'SPEC-W44',
      fulfillmentMode: 'upstream_only',
      routingStrategy: 'priority',
      priority: 1,
      cachedCost: 30,
      cachedStock: 50,
      isEnabled: 1,
      circuitBrokenReason: '',
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 阻断注入空串 "timestamp": "" 遮蔽过期 ts 绕过 5 分钟重放窗口，并拦截 timestamp 与 ts 双字段冲突', async () => {
    const expiredTs = Math.floor(Date.now() / 1000) - 1800; // 30 分钟前
    const freshTs = Math.floor(Date.now() / 1000);

    // 原始使用 ts 签名的过期报文，攻击者额外注入空串 timestamp: ""（buildSortedSignString 忽略空串，签名依然匹配！）
    const originalExpiredPayload: Record<string, unknown> = {
      out_trade_no: 'ORD-W44-TS-A1',
      trade_no: 'SUP-TS-01',
      status: 'failed',
      ts: expiredTs,
    };
    const validOldSig = await signUpstreamParams(
      'hmac_sha256',
      originalExpiredPayload,
      upstreamWebhookSecret
    );

    const shadowedAttackBody = {
      ...originalExpiredPayload,
      timestamp: '',
      sign: validOldSig,
    };
    const shadowRes = await ctx.jsonRequest<{ error: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(shadowedAttackBody),
    });
    expect(shadowRes.status).toBe(401);
    expect(shadowRes.data.error).toContain('过期');

    // 同时传入不一致的 timestamp 与 ts 并重签名 -> 必须 401 拒绝
    const dualTsPayload: Record<string, unknown> = {
      out_trade_no: 'ORD-W44-TS-A1',
      trade_no: 'SUP-TS-02',
      status: 'failed',
      timestamp: freshTs,
      ts: expiredTs,
    };
    dualTsPayload.sign = await signUpstreamParams('hmac_sha256', dualTsPayload, upstreamWebhookSecret);
    const dualRes = await ctx.jsonRequest<{ error: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(dualTsPayload),
    });
    expect(dualRes.status).toBe(401);
    expect(dualRes.data.error).toContain('timestamp 与 ts');
    expect(translateApiErrorMessage(dualRes.data.error, 'UNAUTHORIZED', 'en', 401)).toContain(
      'timestamp and ts fields do not match'
    );
  });

  it('2. 多尝试 localOrderNo 回调精准命中已绑定尝试（绝不误杀在途 A2），且终态 failed 迟到出卡原子隔离为 orphan', async () => {
    const orderNo = 'ORD-W44-MULTI';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W44-MULTI',
      contactEmail: 'buyer-w44@example.com',
      productId,
      productTitle: 'Wave44 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: sourceId,
      upstreamStatus: 'pending',
    });

    // 尝试 1：已失败且绑定了上游单号 SUP-W44-A1
    const [a1] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId,
        sourceName: 'W44 Real Supplier',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-W44',
        quantity: 1,
        upstreamOrderNo: 'SUP-W44-A1',
        upstreamCost: 30,
        status: 'failed',
        purpose: 'order_fulfill',
        errorMessage: '首次采购超时失败',
      })
      .returning();

    // 尝试 2：管理员同源重试在途（尚未分配 upstreamOrderNo）
    const [a2] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 2,
        idempotencyOutTradeNo: `${orderNo}-A2`,
        sourceId,
        sourceName: 'W44 Real Supplier',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-W44',
        quantity: 1,
        upstreamOrderNo: '',
        upstreamCost: 30,
        status: 'pending',
        purpose: 'manual_retry',
      })
      .returning();

    const ts = Math.floor(Date.now() / 1000);

    // 2a. A1 迟到的重复失败回执仅携带 out_trade_no = localOrderNo 与 trade_no = SUP-W44-A1：必须命中 A1 而非误杀在途 A2
    const dupFailA1: Record<string, unknown> = {
      out_trade_no: orderNo,
      trade_no: 'SUP-W44-A1',
      status: 'failed',
      msg: 'A1 duplicate failed notice',
      timestamp: ts,
    };
    dupFailA1.sign = await signUpstreamParams('hmac_sha256', dupFailA1, upstreamWebhookSecret);
    const failRes = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(dupFailA1),
    });
    expect(failRes.status).toBe(200);
    expect(failRes.data.status).toBe('failed');

    const [a2AfterFail] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, a2.id));
    const [ordAfterFail] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(a2AfterFail?.status).toBe('pending');
    expect(a2AfterFail?.upstreamOrderNo).toBe('');
    expect(ordAfterFail?.status).toBe('upstream_pending');

    // 2b. 已处于 failed 的 A1 迟到收到上游真实出卡：必须原子封存至 orphan，不会抢占在途 A2
    const lateSuccA1: Record<string, unknown> = {
      out_trade_no: orderNo,
      trade_no: 'SUP-W44-A1',
      status: 'succeeded',
      cards: ['W44-LATE-A1-SECRET-001'],
      cost: 30,
      timestamp: ts,
    };
    lateSuccA1.sign = await signUpstreamParams('hmac_sha256', lateSuccA1, upstreamWebhookSecret);
    const lateRes = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(lateSuccA1),
    });
    expect(lateRes.status).toBe(200);
    expect(lateRes.data.status).toBe('orphan');

    const [a1AfterLate] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, a1.id));
    expect(a1AfterLate?.status).toBe('orphan');
    const decryptedOrphan = await readStoredCredential(
      ctx.env,
      a1AfterLate?.cardsJson || '[]',
      `upstream-cards:${a1.id}`
    );
    expect(JSON.parse(decryptedOrphan)).toEqual(['W44-LATE-A1-SECRET-001']);

    const [ordStillPending] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ordStillPending?.status).toBe('upstream_pending');

    // 2c. 在途 A2 正常收到出卡回调 -> 成功完结本地订单
    const succA2: Record<string, unknown> = {
      out_trade_no: `${orderNo}-A2`,
      trade_no: 'SUP-W44-A2',
      status: 'succeeded',
      cards: ['W44-VALID-A2-SECRET-002'],
      cost: 28,
      timestamp: ts,
    };
    succA2.sign = await signUpstreamParams('hmac_sha256', succA2, upstreamWebhookSecret);
    const a2Res = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(succA2),
    });
    expect(a2Res.status).toBe(200);
    expect(a2Res.data.status).toBe('delivered');

    const [ordFinal] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ordFinal?.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, orderNo, ordFinal?.deliveredPayload || '')).toBe(
      'W44-VALID-A2-SECRET-002'
    );
  });

  it('3. 跨单复用已绑定的 upstream_order_no 在 Webhook 返回 409 拦截，在主动轮询自动转入 orphan 隔离', async () => {
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: 'ORD-W44-OWNER',
      attemptNo: 1,
      idempotencyOutTradeNo: 'ORD-W44-OWNER-A1',
      sourceId,
      sourceName: 'W44 Real Supplier',
      productId,
      specId: 'default',
      upstreamItemId: 'ITEM-W44',
      quantity: 1,
      upstreamOrderNo: 'SUP-CLAIMED-999',
      upstreamCost: 30,
      status: 'succeeded',
      purpose: 'order_fulfill',
    });

    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W44-VICTIM',
      publicOrderNo: 'PUB-W44-VICTIM',
      contactEmail: 'victim@example.com',
      productId,
      productTitle: 'Wave44 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: sourceId,
      upstreamStatus: 'pending',
    });

    const [victimUp] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: 'ORD-W44-VICTIM',
        attemptNo: 1,
        idempotencyOutTradeNo: 'ORD-W44-VICTIM-A1',
        sourceId,
        sourceName: 'W44 Real Supplier',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-W44',
        quantity: 1,
        upstreamOrderNo: '',
        upstreamCost: 30,
        status: 'pending',
        purpose: 'order_fulfill',
      })
      .returning();

    const ts = Math.floor(Date.now() / 1000);
    const replayCrossPayload: Record<string, unknown> = {
      out_trade_no: 'ORD-W44-VICTIM-A1',
      trade_no: 'SUP-CLAIMED-999',
      status: 'succeeded',
      cards: ['STOLEN-REPLAY-CARD'],
      timestamp: ts,
    };
    replayCrossPayload.sign = await signUpstreamParams(
      'hmac_sha256',
      replayCrossPayload,
      upstreamWebhookSecret
    );
    const whRes = await ctx.jsonRequest<{ error: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(replayCrossPayload),
    });
    expect(whRes.status).toBe(409);
    expect(whRes.data.error).toContain('已被同源其他采购记录占用');
    expect(translateApiErrorMessage(whRes.data.error, 'CONFLICT', 'en', 409)).toContain(
      'already bound to another purchase'
    );

    // 模拟主动查单接口异常返回已被占用的 SUP-CLAIMED-999 -> 自动隔离为 orphan 不会串单交付
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          code: 200,
          data: {
            trade_no: 'SUP-CLAIMED-999',
            status: 'completed',
            cards: ['CROSS-WIRED-POLL-CARD'],
          },
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const pollRes = await pollSingleUpstreamOrder(ctx.env, victimUp.id, 'https://shop.example.com');
    expect(pollRes.status).toBe('orphan');

    const [victimOrderAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-W44-VICTIM'));
    expect(victimOrderAfter?.status).toBe('upstream_pending');
    expect(victimOrderAfter?.deliveredPayload || '').toBe('');
  });

  it('4. 异步上游交付触发出站 order.delivered（支持同步激活覆写），且入站 fulfill-callback 补齐撤销守卫、销量计数、upstreamStatus 与延迟分润同源结算', async () => {
    // 准备一个分站零售代理以验证延迟分润
    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        email: 'agent-w44@example.com',
        displayName: 'W44 Agent',
        passwordHash: 'hash',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w44_v1',
        name: 'W44 Partner',
        levelRank: 1,
        minRecharge: 0,
        discountRate: 0.8,
      })
      .returning();
    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        tierId: tier.id,
        slug: 'w44shop',
        brandName: 'W44 Shop',
        apiKey: '',
        status: 'active',
      })
      .returning();

    const whSecret = 'w44_outbound_sync_secret';
    await ctx.db.insert(outboundWebhooks).values({
      ownerAgentId: 0,
      name: 'W44 Activation Hook',
      url: 'https://activation-w44.example.com/hook',
      secretEnc: await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), whSecret),
      eventsJson: JSON.stringify(['order.delivered']),
      enabled: 1,
      allowFulfillOverride: 1,
    });

    // 4a. 异步上游回调交付订单 -> 自动广播出站 order.delivered 并应用外部同步激活覆写
    const asyncOrderNo = 'ORD-W44-ASYNC-HOOK';
    await ctx.db.insert(orders).values({
      orderNo: asyncOrderNo,
      publicOrderNo: 'PUB-W44-ASYNC-HOOK',
      agentId: agent.id,
      contactEmail: 'async-buyer@example.com',
      productId,
      productTitle: 'Wave44 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 100,
      totalAmount: 100,
      paymentMethod: 'balance',
      status: 'upstream_pending',
      fulfillmentSource: 'upstream',
      upstreamSourceId: sourceId,
      upstreamStatus: 'pending',
    });
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: asyncOrderNo,
      attemptNo: 1,
      idempotencyOutTradeNo: `${asyncOrderNo}-A1`,
      sourceId,
      sourceName: 'W44 Real Supplier',
      productId,
      specId: 'default',
      upstreamItemId: 'ITEM-W44',
      quantity: 1,
      upstreamCost: 30,
      status: 'pending',
      purpose: 'order_fulfill',
    });

    const outboundCalls: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      outboundCalls.push(url);
      return new Response(JSON.stringify({ delivered_payload: 'W44-SYNC-ACTIVATED-LICENSE-777' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const ts = Math.floor(Date.now() / 1000);
    const upPayload: Record<string, unknown> = {
      out_trade_no: `${asyncOrderNo}-A1`,
      trade_no: 'SUP-W44-ASYNC-1',
      status: 'succeeded',
      cards: ['RAW-SUPPLIER-SEED-001'],
      cost: 30,
      timestamp: ts,
    };
    upPayload.sign = await signUpstreamParams('hmac_sha256', upPayload, upstreamWebhookSecret);
    const asyncWhRes = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(upPayload),
    });
    expect(asyncWhRes.status).toBe(200);
    expect(asyncWhRes.data.status).toBe('delivered');
    expect(outboundCalls).toContain('https://activation-w44.example.com/hook');

    const [asyncOrdAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, asyncOrderNo));
    expect(asyncOrdAfter?.commissionAmount).toBe(20); // 100 - 100 * 0.8 = 20
    expect(await readDeliveryPayload(ctx.env, asyncOrderNo, asyncOrdAfter?.deliveredPayload || '')).toBe(
      'W44-SYNC-ACTIVATED-LICENSE-777'
    );

    const [prodAfterAsync] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(prodAfterAsync?.salesCount).toBe(1);

    // 4b. 入站 /api/webhooks/fulfill-callback：命中 order-abort 撤销锁时拦截并释放重放槽位；移除撤销锁后补齐销量 (+2)、upstreamStatus='delivered' 与延迟分润 (+40)
    const inboundOrderNo = 'ORD-W44-INBOUND-2';
    await ctx.db.insert(orders).values({
      orderNo: inboundOrderNo,
      publicOrderNo: 'PUB-W44-INBOUND-2',
      agentId: agent.id,
      contactEmail: 'inbound-buyer@example.com',
      productId,
      productTitle: 'Wave44 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 100,
      totalAmount: 200,
      paymentMethod: 'balance',
      status: 'fulfillment_failed',
      fulfillmentSource: 'upstream',
      upstreamStatus: 'failed',
      upstreamError: 'upstream timeout',
    });

    const abortKey = walletEventKey('order-abort-request', inboundOrderNo);
    await ctx.db.insert(walletEvents).values({
      eventKey: abortKey,
      attemptId: 'abort-test-w44',
      amount: 200,
    });

    const cbTs = String(Math.floor(Date.now() / 1000));
    const cbBody = JSON.stringify({
      order_no: inboundOrderNo,
      delivered_payload: 'W44-INBOUND-CARD-A\nW44-INBOUND-CARD-B',
    });
    const cbSig = await computeWebhookHmacHex(whSecret, cbTs, cbBody);
    const deliveryId = 'deliv-w44-inbound-abort-check';

    const blockedByAbort = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': cbTs,
        'X-AcctHub-Signature': `sha256=${cbSig}`,
        'X-AcctHub-Delivery-Id': deliveryId,
      },
      body: cbBody,
    });
    expect(blockedByAbort.status).toBe(409);

    // 移除撤销标记后，使用相同 X-AcctHub-Delivery-Id 重试必须成功（证明 CAS 失败未污染重放槽位）
    await ctx.db.delete(walletEvents).where(eq(walletEvents.eventKey, abortKey));
    const inboundOk = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      '/api/webhooks/fulfill-callback',
      {
        method: 'POST',
        headers: {
          'X-AcctHub-Timestamp': cbTs,
          'X-AcctHub-Signature': `sha256=${cbSig}`,
          'X-AcctHub-Delivery-Id': deliveryId,
        },
        body: cbBody,
      }
    );
    expect(inboundOk.status).toBe(200);
    expect(inboundOk.data.status).toBe('delivered');

    const [inboundOrdAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, inboundOrderNo));
    expect(inboundOrdAfter?.status).toBe('delivered');
    expect(inboundOrdAfter?.upstreamStatus).toBe('delivered');
    expect(inboundOrdAfter?.upstreamError).toBe('');
    expect(inboundOrdAfter?.commissionAmount).toBe(40); // 200 - 200 * 0.8 = 40

    const [prodAfterInbound] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(prodAfterInbound?.salesCount).toBe(3); // 1 + 2 = 3
  });
});
