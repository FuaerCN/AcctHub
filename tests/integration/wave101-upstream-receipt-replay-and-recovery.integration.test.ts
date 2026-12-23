import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  outboundWebhooks,
  products,
  upstreamOrders,
  upstreamSources,
} from '../../worker/db/schema/index';
import { pollSingleUpstreamOrder } from '../../worker/domains/upstream/upstream.poll.service';
import { upstreamFetch } from '../../worker/domains/upstream/upstream.signer';
import type { UpstreamSourceRow } from '../../worker/domains/upstream/upstream.types';
import {
  computeWebhookHmacHex,
  handleExternalFulfillCallback,
  resetInboundWebhookReplayCacheForTest,
} from '../../worker/domains/webhooks/webhooks.callback.service';
import { testAdminWebhook } from '../../worker/domains/webhooks/webhooks.service';
import { outboundWebhookSecretScope, sealScopedVaultCredential } from '../../worker/infra/credential-storage';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 101：上游履约幂等恢复隔离、入站防重放锁异常自愈与 3xx 流句柄释放', () => {
  let ctx: TestAppContext;
  let productId: number;

  beforeEach(async () => {
    resetInboundWebhookReplayCacheForTest();
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w101', name: 'W101 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w101', name: 'W101 分类', groupId: grp.id })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w101',
        title: 'W101 测试商品',
        categoryId: cat.id,
        basePrice: 29.9,
        deliveryType: 'auto',
      })
      .returning();
    productId = prod.id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    resetInboundWebhookReplayCacheForTest();
    await ctx.close();
  });

  it('1. 入站 Webhook 回调在 D1 瞬态异常时自动释放内存与持久化防重放锁，重试可正常交付并阻断二次重放', async () => {
    const secret = 'w101-inbound-webhook-secret-9988';
    const secretEnc = await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), secret);
    await ctx.db.insert(outboundWebhooks).values({
      ownerAgentId: 0,
      name: 'W101 自动回填钩子',
      url: 'https://hooks.example.com/w101',
      secretEnc,
      eventsJson: JSON.stringify(['order.delivered']),
      enabled: 1,
      allowFulfillOverride: 1,
    });

    const orderNo = 'ORD-W101-REPLAY-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'W101 测试商品',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 29.9,
      totalAmount: 29.9,
      contactEmail: 'buyer@example.com',
      status: 'upstream_pending',
      productOwnerAgentId: 0,
    });

    const payload = { order_no: orderNo, delivered_payload: 'REAL-CARD-W101-ALPHA' };
    const bodyText = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    const sig = await computeWebhookHmacHex(secret, ts, bodyText);
    const buildReq = () =>
      new Request('https://shop.example.com/api/webhooks/fulfill-callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AcctHub-Timestamp': ts,
          'X-AcctHub-Signature': `sha256=${sig}`,
          'X-AcctHub-Delivery-Id': 'deliv-w101-transient-1',
        },
        body: bodyText,
      });

    // 注入一次瞬态 D1 异常：在 claimInboundWebhookReplayRepo 成功之后查询 orders 时抛错
    const origPrepare = ctx.env.DB.prepare.bind(ctx.env.DB);
    let injected = false;
    const transientDb = new Proxy(ctx.env.DB, {
      get(target, prop, receiver) {
        if (prop === 'prepare') {
          return (sql: string) => {
            if (!injected && /from\s+"?orders"?/i.test(sql)) {
              injected = true;
              throw new Error('simulated transient D1 timeout');
            }
            return origPrepare(sql);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === 'function' ? val.bind(target) : val;
      },
    });

    await expect(
      handleExternalFulfillCallback({ ...ctx.env, DB: transientDb }, buildReq(), bodyText, payload)
    ).rejects.toThrow('simulated transient D1 timeout');

    // 同一个 Delivery-Id 与签名随后重试必须能够成功交付（防重放锁未泄漏）
    const okRes = await handleExternalFulfillCallback(ctx.env, buildReq(), bodyText, payload);
    expect(okRes).toEqual({ ok: true, order_no: orderNo, status: 'delivered' });

    // 交付落盘后，相同 Delivery-Id 的真正重放仍被严格拦截
    await expect(handleExternalFulfillCallback(ctx.env, buildReq(), bodyText, payload)).rejects.toMatchObject(
      { status: 409 }
    );
  });

  it('2. upstreamFetch 与出站 Webhook 拦截 3xx 重定向时主动取消 Response.body 防止 Workers 连接泄漏', async () => {
    let upstreamCancelled = false;
    let webhookCancelled = false;
    const makeRedirectResp = (onCancel: () => void) =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('redirecting'));
          },
          cancel() {
            onCancel();
          },
        }),
        { status: 302, headers: { Location: 'https://evil.example.com/internal' } }
      );

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        makeRedirectResp(() => {
          upstreamCancelled = true;
        })
      )
      .mockResolvedValueOnce(
        makeRedirectResp(() => {
          webhookCancelled = true;
        })
      );

    const fakeSource = {
      id: 99,
      name: 'W101 Source',
      adapter_type: 'generic_rest',
      base_url: 'https://upstream.example.com',
      auth_mode: 'header_bearer',
      proxy_relay_url: '',
    } as unknown as UpstreamSourceRow;

    const upRes = await upstreamFetch(ctx.env, fakeSource, 'https://upstream.example.com/v1/order');
    expect(upRes.ok).toBe(false);
    expect(upRes.status).toBe(302);
    expect(upstreamCancelled).toBe(true);

    const [wh] = await ctx.db
      .insert(outboundWebhooks)
      .values({
        ownerAgentId: 0,
        name: 'W101 Redirect Hook',
        url: 'https://hooks.example.com/redirect',
        secretEnc: '',
        eventsJson: JSON.stringify(['order.delivered']),
        enabled: 1,
        allowFulfillOverride: 0,
      })
      .returning();

    const whRes = await testAdminWebhook(ctx.env, wh.id);
    expect(whRes.ok).toBe(false);
    expect(whRes.status).toBe(302);
    expect(webhookCancelled).toBe(true);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it('3. testAdminWebhook 测试事件严禁解析同步覆写载荷，避免无效样例回包误伤连通性测试', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ delivered_payload: 'vip.demo@accthub.mail----Pass!1234----2FA:JBSWY3DPEHPK3PXP' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const [wh] = await ctx.db
      .insert(outboundWebhooks)
      .values({
        ownerAgentId: 0,
        name: 'W101 Test Echo Hook',
        url: 'https://hooks.example.com/echo',
        secretEnc: '',
        eventsJson: JSON.stringify(['order.delivered']),
        enabled: 1,
        allowFulfillOverride: 1,
      })
      .returning();

    const res = await testAdminWebhook(ctx.env, wh.id);
    expect(res.ok).toBe(true);
    expect(res.status).toBe(200);
    expect(res.error).toBe('');
  });

  it('4. pollSingleUpstreamOrder 已出卡恢复分支拦截非沙盒上游的内置演示样例卡密并转存 orphan', async () => {
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: 'W101 Real Upstream',
        adapterType: 'generic_rest',
        baseUrl: 'https://supplier.example.com',
        authMode: 'header_bearer',
      })
      .returning();

    const orderNo = 'ORD-W101-SAMPLE-RECOVERY';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      productId,
      productTitle: 'W101 测试商品',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 29.9,
      totalAmount: 29.9,
      contactEmail: 'buyer2@example.com',
      status: 'upstream_pending',
      productOwnerAgentId: 0,
    });

    const [upOrder] = await ctx.db
      .insert(upstreamOrders)
      .values({
        localOrderNo: orderNo,
        attemptNo: 1,
        idempotencyOutTradeNo: `${orderNo}-A1`,
        sourceId: src.id,
        sourceName: src.name,
        productId,
        specId: 'default',
        upstreamItemId: 'item-1',
        quantity: 1,
        upstreamCost: 12.5,
        status: 'succeeded',
        purpose: 'order_fulfill',
        cardsJson: JSON.stringify(['vip.demo@accthub.mail----Pass!1234----2FA:JBSWY3DPEHPK3PXP']),
      })
      .returning();

    const res = await pollSingleUpstreamOrder(ctx.env, upOrder.id, 'https://shop.example.com');
    expect(res.status).toBe('orphan');
    expect(res.errorMessage).toContain('演示样例卡密');

    const [afterUp] = await ctx.db.select().from(upstreamOrders).where(eq(upstreamOrders.id, upOrder.id));
    expect(afterUp?.status).toBe('orphan');

    const [afterOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(afterOrder?.status).toBe('upstream_pending');
  });
});
