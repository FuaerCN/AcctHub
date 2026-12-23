import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  outboundWebhooks,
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
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import {
  computeWebhookHmacHex,
  dispatchBusinessWebhookEvent,
  resetInboundWebhookReplayCacheForTest,
} from '../../worker/domains/webhooks/webhooks.service';
import {
  containsBuiltInSampleCredential,
  outboundWebhookSecretScope,
  sealScopedVaultCredential,
} from '../../worker/infra/credential-storage';
import { encryptSecret } from '../../worker/infra/crypto';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 28：上游供应链同步/异步样例凭据拦截、售后换新异步失败解绑锁与 Webhook 多行/重放槽位硬化', () => {
  let ctx: TestAppContext;
  let productId: number;
  let primarySourceId: number;
  let backupSourceId: number;
  const webhookSecret = 'w28_upstream_hmac_secret_2026';

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    resetInboundWebhookReplayCacheForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w28-group', name: 'Wave28 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w28-cat', name: 'Wave28 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w28-upstream-prod',
        title: 'Wave28 Upstream Product',
        basePrice: 50,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 50 }]),
        isActive: 1,
        stockMode: 'auto_cards',
        deliveryType: 'card',
      })
      .returning({ id: products.id });
    productId = prod.id;

    const encWebhookSecret = await encryptSecret(ctx.env, webhookSecret);
    const encApiKey = await encryptSecret(ctx.env, 'w28_api_key_real');

    const [src1] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W28 Real Primary',
        adapterType: 'generic_json',
        baseUrl: 'https://supplier-primary.example.com/api',
        orderUrl: 'https://supplier-primary.example.com/api/order',
        queryOrderUrl: 'https://supplier-primary.example.com/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: encApiKey,
        webhookSecretEnc: encWebhookSecret,
        status: 'active',
        cachedBalance: 1000,
      })
      .returning({ id: upstreamSources.id });
    primarySourceId = src1.id;

    const [src2] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W28 Real Backup',
        adapterType: 'generic_json',
        baseUrl: 'https://supplier-backup.example.com/api',
        orderUrl: 'https://supplier-backup.example.com/api/order',
        queryOrderUrl: 'https://supplier-backup.example.com/api/query',
        authMode: 'hmac_sha256',
        apiKeyEnc: encApiKey,
        webhookSecretEnc: encWebhookSecret,
        status: 'active',
        cachedBalance: 1000,
      })
      .returning({ id: upstreamSources.id });
    backupSourceId = src2.id;

    await ctx.db.insert(productUpstreamBindings).values([
      {
        productId,
        specId: 'default',
        sourceId: primarySourceId,
        upstreamItemId: 'ITEM-PRIMARY',
        upstreamSpecId: 'SPEC-1',
        fulfillmentMode: 'upstream_only',
        routingStrategy: 'priority',
        priority: 1,
        cachedCost: 20,
        cachedStock: 50,
        isEnabled: 1,
        circuitBrokenReason: '',
      },
      {
        productId,
        specId: 'default',
        sourceId: backupSourceId,
        upstreamItemId: 'ITEM-BACKUP',
        upstreamSpecId: 'SPEC-1',
        fulfillmentMode: 'upstream_only',
        routingStrategy: 'priority',
        priority: 2,
        cachedCost: 22,
        cachedStock: 50,
        isEnabled: 1,
        circuitBrokenReason: '',
      },
    ]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('containsBuiltInSampleCredential 应识别单行及多行拼接中的内置演示样例卡密', () => {
    expect(
      containsBuiltInSampleCredential('REAL-KEY-1\nvip.demo@accthub.mail----Pass!123----2FA:JBSWY3DPEHPK3PXP')
    ).toBe(true);
    expect(
      containsBuiltInSampleCredential(
        'REAL-KEY-1\nREAL-KEY-2\nmember.test@accthub.mail----Pass!99----2FA:JBSWY3DPEHPK3PXP'
      )
    ).toBe(true);
    expect(containsBuiltInSampleCredential('REAL-KEY-1\nREAL-KEY-2')).toBe(false);
  });

  it('真实上游同步下单返回内置样例卡密时，应立即封存 orphan 且严禁切源造成双重扣款', async () => {
    const orderNo = 'ORD-W28-SYNC-SAMPLE';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave28 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      contactEmail: 'buyer@example.com',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'paid',
      paymentMethod: 'stripe',
      channel: 'web',
    });

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'succeeded',
          order_no: 'SUP-ORD-SAMPLE-001',
          cost: 20,
          cards: ['REAL-HEADER\nvip.demo@accthub.mail----Pass!123----2FA:JBSWY3DPEHPK3PXP'],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const outcome = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: orderNo,
      productId,
      specId: 'default',
      quantity: 1,
      contactEmail: 'buyer@example.com',
      originUrl: 'https://shop.example.com',
      purpose: 'order_fulfill',
    });

    expect(outcome.status).toBe('failed');
    expect(outcome.cards).toEqual([]);
    expect(outcome.errorMessage).toContain('样例卡密');
    // 不会切源发起第二次采购（只调用一次 fetch，且数据库仅 1 条 orphan 记录）
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const rows = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.localOrderNo, orderNo));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('orphan');
    expect(rows[0]?.sourceId).toBe(primarySourceId);
  });

  it('售后换新采购经 pollSingleUpstreamOrder 查单确认失败时，应解除 replacement_ticket_id 唯一槽位锁', async () => {
    const orderNo = 'ORD-W28-POLL-FAIL';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave28 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      contactEmail: 'buyer@example.com',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'delivered',
      paymentMethod: 'stripe',
      channel: 'web',
    });
    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W28-POLL-1',
        orderNo,
        contactEmail: 'buyer@example.com',
        subject: '售后换卡',
        status: 'open',
      })
      .returning({ id: supportTickets.id });

    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}`,
        sourceId: primarySourceId,
        sourceName: 'W28 Real Primary',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-PRIMARY',
        upstreamSpecId: 'SPEC-1',
        quantity: 1,
        upstreamCost: 20,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning({ id: upstreamOrders.id });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ status: 'failed', msg: 'upstream supplier rejected' }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );

    const pollRes = await pollSingleUpstreamOrder(ctx.env, upOrder.id, 'https://shop.example.com');
    expect(pollRes.status).toBe('failed');

    const [afterRow] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(afterRow?.status).toBe('failed');
    expect(afterRow?.replacementTicketId).toBeNull();

    // 解除唯一锁后，同一工单可顺利发起第二次换新尝试而不触发唯一索引死锁
    const [retryRow] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: `${orderNo}-RP-${ticket.id}`,
        attemptNo: 2,
        idempotencyOutTradeNo: `${orderNo}-RP-${ticket.id}-A2`,
        sourceId: backupSourceId,
        sourceName: 'W28 Real Backup',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-BACKUP',
        upstreamSpecId: 'SPEC-1',
        quantity: 1,
        upstreamCost: 22,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning({ id: upstreamOrders.id });
    expect(retryRow?.id).toBeGreaterThan(upOrder.id);
  });

  it('售后换新采购经签名 Webhook 回调通知失败时，应解除 replacement_ticket_id 唯一槽位锁', async () => {
    const orderNo = 'ORD-W28-WH-FAIL';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave28 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      contactEmail: 'buyer@example.com',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'delivered',
      paymentMethod: 'stripe',
      channel: 'web',
    });
    const [ticket] = await ctx.db
      .insert(supportTickets)
      .values({
        ticketNo: 'TK-W28-WH-1',
        orderNo,
        contactEmail: 'buyer@example.com',
        subject: '售后换卡回调失败',
        status: 'open',
      })
      .returning({ id: supportTickets.id });

    const outTradeNo = `${orderNo}-RP-${ticket.id}`;
    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: outTradeNo,
        attemptNo: 1,
        idempotencyOutTradeNo: outTradeNo,
        sourceId: primarySourceId,
        sourceName: 'W28 Real Primary',
        productId,
        specId: 'default',
        upstreamItemId: 'ITEM-PRIMARY',
        upstreamSpecId: 'SPEC-1',
        quantity: 1,
        upstreamCost: 20,
        status: 'pending',
        purpose: 'after_sale_replace',
        replacementTicketId: ticket.id,
        replacementOrderNo: orderNo,
      })
      .returning({ id: upstreamOrders.id });

    const ts = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      out_trade_no: outTradeNo,
      status: 'failed',
      msg: 'upstream card exhausted',
      timestamp: ts,
    };
    payload.sign = await signUpstreamParams('hmac_sha256', payload, webhookSecret);

    const res = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      `/api/webhooks/upstream/${primarySourceId}`,
      {
        method: 'POST',
        body: JSON.stringify(payload),
      }
    );
    expect(res.status).toBe(200);
    expect(res.data.status).toBe('failed');

    const [afterRow] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(afterRow?.status).toBe('failed');
    expect(afterRow?.replacementTicketId).toBeNull();
  });

  it('入站 fulfill-callback 应拦截多行夹带样例卡密，并在订单未就绪失败时释放重放槽位允许重试交付', async () => {
    const whSecret = 'whsec_w28_inbound_secret_key';
    await ctx.db.insert(outboundWebhooks).values({
      ownerAgentId: 0,
      name: 'W28 Inbound Hook',
      url: 'https://partner.example.com/hook',
      secretEnc: await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), whSecret),
      eventsJson: JSON.stringify(['order.delivered']),
      enabled: 1,
      allowFulfillOverride: 1,
    });

    const orderNo = 'ORD-W28-INBOUND-CB';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave28 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      contactEmail: 'buyer@example.com',
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'pending',
      paymentMethod: 'stripe',
      channel: 'web',
    });

    const ts = String(Math.floor(Date.now() / 1000));

    // 1) 多行夹带内置演示样例卡密 -> 400 拒绝
    const multiSampleBody = JSON.stringify({
      order_no: orderNo,
      delivered_payload: 'REAL-CARD-LINE-1\nvip.demo@accthub.mail----Pass!123----2FA:JBSWY3DPEHPK3PXP',
    });
    const multiSampleSig = await computeWebhookHmacHex(whSecret, ts, multiSampleBody);
    const sampleRes = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${multiSampleSig}`,
        'X-AcctHub-Delivery-Id': 'deliv-w28-multiline-sample',
      },
      body: multiSampleBody,
    });
    expect(sampleRes.status).toBe(400);

    // 2) 订单尚未支付（pending）时回调到达 -> 409，但不永久烧毁 Delivery-Id 槽位
    const validBody = JSON.stringify({
      order_no: orderNo,
      delivered_payload: 'REAL-CARD-LINE-1\nREAL-CARD-LINE-2',
    });
    const validSig = await computeWebhookHmacHex(whSecret, ts, validBody);
    const earlyRes = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${validSig}`,
        'X-AcctHub-Delivery-Id': 'deliv-w28-retry-slot',
      },
      body: validBody,
    });
    expect(earlyRes.status).toBe(409);

    // 订单推进为 upstream_pending 后使用同一 Delivery-Id 重试 -> 200 成功交付
    await ctx.db.update(orders).set({ status: 'upstream_pending' }).where(eq(orders.orderNo, orderNo));
    const deliveredRes = await ctx.jsonRequest<{ ok: boolean; status: string }>(
      '/api/webhooks/fulfill-callback',
      {
        method: 'POST',
        headers: {
          'X-AcctHub-Timestamp': ts,
          'X-AcctHub-Signature': `sha256=${validSig}`,
          'X-AcctHub-Delivery-Id': 'deliv-w28-retry-slot',
        },
        body: validBody,
      }
    );
    expect(deliveredRes.status).toBe(200);
    expect(deliveredRes.data.status).toBe('delivered');

    // 已交付后再次重放同一 Delivery-Id -> 409 重放拦截
    const replayRes = await ctx.jsonRequest('/api/webhooks/fulfill-callback', {
      method: 'POST',
      headers: {
        'X-AcctHub-Timestamp': ts,
        'X-AcctHub-Signature': `sha256=${validSig}`,
        'X-AcctHub-Delivery-Id': 'deliv-w28-retry-slot',
      },
      body: validBody,
    });
    expect(replayRes.status).toBe(409);
  });

  it('出站同步 Webhook 响应返回含内置演示样例卡密的 delivered_payload 时，应拒绝覆写订单并记录错误', async () => {
    const whSecret = 'whsec_w28_outbound_secret_key';
    const [hook] = await ctx.db
      .insert(outboundWebhooks)
      .values({
        ownerAgentId: 0,
        name: 'W28 Outbound Override Hook',
        url: 'https://partner.example.com/sync-fulfill',
        secretEnc: await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), whSecret),
        eventsJson: JSON.stringify(['order.delivered']),
        enabled: 1,
        allowFulfillOverride: 1,
      })
      .returning({ id: outboundWebhooks.id });

    const orderNo = 'ORD-W28-OUTBOUND-SAMPLE';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'Wave28 Upstream Product',
      specId: 'default',
      specName: '默认规格',
      contactEmail: 'buyer@example.com',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'paid',
      paymentMethod: 'stripe',
      channel: 'web',
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          delivered_payload: 'REAL-CARD-1\nvip.demo@accthub.mail----Pass!123----2FA:JBSWY3DPEHPK3PXP',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const outRes = await dispatchBusinessWebhookEvent(ctx.env, 'order.delivered', { order_no: orderNo });
    expect(outRes.deliveredPayloadOverride).toBeUndefined();

    const [orderRow] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(orderRow?.status).toBe('paid');
    expect(orderRow?.deliveredPayload || '').toBe('');

    const [hookRow] = await ctx.db.select().from(outboundWebhooks).where(eq(outboundWebhooks.id, hook.id));
    expect(hookRow?.lastError).toContain('内置演示样本卡密');
  });
});
