import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  helpArticles,
  orders,
  paymentIntents,
  productCards,
  products,
  tenantDomains,
  upstreamOrders,
  upstreamSources,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { isSelectableCardLockedByOtherOrderRepo } from '../../worker/domains/commerce/commerce.repo';
import { recoverImmediateOrderAborts } from '../../worker/domains/orders/orders.wallet.repo';
import { listPendingUpstreamOrderIdsRepo } from '../../worker/domains/upstream/upstream.poll.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { hmacSha256Hex } from '../../worker/infra/crypto';
import {
  bumpEdgeCacheVersion,
  EDGE_CACHE_SKIP_INVALIDATION_HEADER,
  resetEdgeCacheInFlightForTest,
  resetRateLimitBucketsForTest,
  withEdgeCache,
} from '../../worker/infra/security';
import { createTestApp } from './helpers/test-app';
import { seedWave42MultiTenantStorefront, WAVE42_EQP_CASES } from './helpers/wave42-eqp-cases';

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 42：Drizzle 26 组索引与热查询重写零全表扫描 + 边缘缓存单调淘汰水位/RFC9110 协商/防惊群租户级精准失效', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('1. 35 条结账选号/幂等恢复/优惠券 CDK/工单守卫/分润追偿/上游轮询热查询全部命中索引且零全表 SCAN 与零 TEMP B-TREE', async () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      const sql = readFileSync(join(process.cwd(), 'migrations', '0000_accthub_baseline.sql'), 'utf8');
      for (const stmt of sql.split('--> statement-breakpoint')) {
        const s = stmt.trim();
        if (s) db.exec(s);
      }
      for (const [name, querySql, expectedIndex, flags] of WAVE42_EQP_CASES) {
        const plan = db
          .prepare(`EXPLAIN QUERY PLAN ${querySql}`)
          .all()
          .map((r) => String((r as { detail?: string }).detail || ''))
          .join(' | ');
        expect(plan, `[${name}] 应命中索引 ${expectedIndex}，实际: ${plan}`).toContain(expectedIndex);
        expect(plan, `[${name}] 不应产生 TEMP B-TREE，实际: ${plan}`).not.toContain('TEMP B-TREE');
        if (flags !== 'index_scan') {
          expect(plan, `[${name}] 不应发生全表 SCAN，实际: ${plan}`).not.toMatch(/\bSCAN\b/);
        }
        if (flags === 'covering') {
          expect(plan, `[${name}] 应命中 COVERING INDEX，实际: ${plan}`).toContain('COVERING INDEX');
        }
      }
    } finally {
      db.close();
    }

    const ctx = createTestApp();
    try {
      const [abortUser] = await ctx.db
        .insert(users)
        .values({ email: 'abort@example.test', displayName: 'Abort User', passwordHash: 'h', balance: 0 })
        .returning();
      const [prod] = await ctx.db
        .insert(products)
        .values({ categoryId: 1, slug: 'w42-repo-prod', title: 'W42 校验商品', basePrice: 10, isActive: 1 })
        .returning();
      const [cLocked, cFree] = await ctx.db
        .insert(productCards)
        .values([
          { productId: prod.id, cardContent: 'C-LOCK', publicLabel: 'L1' },
          { productId: prod.id, cardContent: 'C-FREE', publicLabel: 'L2' },
        ])
        .returning();
      await ctx.db.insert(orders).values([
        {
          orderNo: 'ORD-W42-CARD-1',
          contactEmail: 'sel@example.test',
          productId: prod.id,
          productTitle: prod.title,
          unitPrice: 10,
          totalAmount: 10,
          status: 'pending_payment',
        },
        {
          orderNo: 'AH-W42-ABORT-1',
          userId: abortUser.id,
          contactEmail: 'abort@example.test',
          productId: prod.id,
          productTitle: prod.title,
          unitPrice: 10,
          totalAmount: 10,
          status: 'processing',
        },
        {
          orderNo: 'AH-W42-UPPEND-1',
          contactEmail: 'up@example.test',
          productId: prod.id,
          productTitle: prod.title,
          unitPrice: 10,
          totalAmount: 10,
          status: 'upstream_pending',
        },
      ]);
      await ctx.db.insert(paymentIntents).values({
        intentNo: 'PAY-W42-CARD-1',
        bizType: 'order',
        bizRef: 'ORD-W42-CARD-1',
        provider: 'epay',
        amountCny: 10,
        payAmount: 10,
        status: 'pending',
        payloadJson: JSON.stringify({ fulfillment: { selectedCardId: cLocked.id } }),
        expiresAt: '2099-12-31 23:59:59',
      });
      expect(await isSelectableCardLockedByOtherOrderRepo(ctx.db, cLocked.id)).toBe(true);
      expect(await isSelectableCardLockedByOtherOrderRepo(ctx.db, cFree.id)).toBe(false);
      await ctx.db.insert(walletEvents).values({
        eventKey: JSON.stringify(['order-abort-request', 'AH-W42-ABORT-1']),
        attemptId: 'att-w42-abort-1',
        amount: 0,
      });
      await recoverImmediateOrderAborts(ctx.db);
      const [abortedOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W42-ABORT-1'));
      expect(abortedOrder?.status).toBe('refunded');

      const [src] = await ctx.db
        .insert(upstreamSources)
        .values({ name: 'W42 货源', baseUrl: 'https://up.example.test', adapterType: 'mock_sandbox' })
        .returning();
      const [upInFlight, upUnsynced] = await ctx.db
        .insert(upstreamOrders)
        .values([
          {
            localOrderNo: 'AH-W42-OTHER',
            idempotencyOutTradeNo: 'AH-W42-OTHER-A1',
            sourceId: src.id,
            status: 'pending',
            purpose: 'order_fulfill',
          },
          {
            localOrderNo: 'AH-W42-UPPEND-1',
            idempotencyOutTradeNo: 'AH-W42-UPPEND-1-A1',
            sourceId: src.id,
            status: 'succeeded',
            purpose: 'order_fulfill',
          },
        ])
        .returning();
      const pendingUpIds = await listPendingUpstreamOrderIdsRepo(ctx.db, 10);
      expect(pendingUpIds).toEqual(expect.arrayContaining([upInFlight.id, upUnsynced.id]));
    } finally {
      ctx.close();
    }
  });

  it('2. 边缘缓存单调淘汰水位 (>2048 租户防旧缓存复活)、RFC 9110 引号含逗号 If-None-Match 304、HEAD 零响应体预热与重复斜杠/参数折叠', async () => {
    const { store } = installMemoryEdgeCache();
    bumpEdgeCacheVersion({ scope: 'all' });

    const mini = new Hono();
    let computeCount = 0;
    mini.on(['GET', 'HEAD'], '*', (c) =>
      withEdgeCache(c, 15, async () => ({ ok: true, seq: ++computeCount }), {
        namespace: 'catalog',
        tenantScope: 't_1',
      })
    );

    const headWarm = await mini.request(
      'https://tenant1.shop.example.com/api/items?tag=pro&tag=pro&a=1&a=1',
      {
        method: 'HEAD',
      }
    );
    expect(headWarm.status).toBe(200);
    expect(headWarm.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(await headWarm.text()).toBe('');
    expect(computeCount).toBe(1);
    expect(store.size).toBe(1);

    const getHit = await mini.request('https://tenant1.shop.example.com/api//items/?a=1&tag=pro');
    expect(getHit.status).toBe(200);
    expect(getHit.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(await getHit.json()).toEqual({ ok: true, seq: 1 });

    const headHit = await mini.request('https://tenant1.shop.example.com/api/items?a=1&tag=pro', {
      method: 'HEAD',
    });
    expect(headHit.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(await headHit.text()).toBe('');

    const realEtag = getHit.headers.get('ETag') ?? '';
    const inmRes = await mini.request('https://tenant1.shop.example.com/api/items?a=1&tag=pro', {
      headers: { 'If-None-Match': `W/"canary,v1", "other,comma,tag", ${realEtag}` },
    });
    expect(inmRes.status).toBe(304);
    expect(inmRes.headers.get('X-Edge-Cache')).toBe('HIT');
    expect(await inmRes.text()).toBe('');

    bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: 1 });
    const afterBump = await mini.request('https://tenant1.shop.example.com/api/items?a=1&tag=pro');
    expect(afterBump.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(await afterBump.json()).toEqual({ ok: true, seq: 2 });

    bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: 1 });
    for (let tid = 10_000; tid < 12_100; tid++) {
      bumpEdgeCacheVersion({ scope: 'catalog', tenantAgentId: tid });
    }
    const afterEviction = await mini.request('https://tenant1.shop.example.com/api/items?a=1&tag=pro');
    expect(afterEviction.headers.get('X-Edge-Cache')).toBe('MISS');
    expect(((await afterEviction.json()) as { seq: number }).seq).toBe(3);

    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      await ctx.db.insert(helpArticles).values({
        ownerAgentId: 0,
        category: 'faq',
        title: '如何提取卡密',
        content: '付款后自动展示',
        sortOrder: 1,
      });
      const helpHead = await ctx.request('https://shop.example.com/api/storefront/help', { method: 'HEAD' });
      expect(helpHead.headers.get('X-Edge-Cache')).toBe('MISS');
      expect(await helpHead.text()).toBe('');
      const helpGet = await ctx.request('https://shop.example.com/api/storefront/help');
      expect(helpGet.headers.get('X-Edge-Cache')).toBe('HIT');
      expect(((await helpGet.json()) as { articles: Array<{ title: string }> }).articles[0]?.title).toBe(
        '如何提取卡密'
      );
    } finally {
      ctx.close();
    }
  });

  it('3. 下单/回调/总控防惊群精准失效：未付异步单与非库存回调零误杀、分站私有单与代理/域名操作仅失效目标租户', async () => {
    installMemoryEdgeCache();
    bumpEdgeCacheVersion({ scope: 'all' });
    const ctx = createTestApp({
      MAIN_HOSTNAMES: 'shop.example.com',
    });
    try {
      const {
        agentA,
        buyer,
        mainProd,
        selectProd,
        privProdA,
        selectableCard,
        mainBuyerAuth,
        alphaBuyerAuth,
      } = await seedWave42MultiTenantStorefront(ctx);
      const cacheHeader = async (url: string) => (await ctx.request(url)).headers.get('X-Edge-Cache');

      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');

      const unpaidAsync = await ctx.jsonRequest('https://shop.example.com/api/orders', {
        method: 'POST',
        headers: mainBuyerAuth,
        body: JSON.stringify({
          product_id: mainProd.id,
          quantity: 1,
          contact_email: buyer.email,
          payment_method: 'epay',
        }),
      });
      expect(unpaidAsync.status).toBe(200);
      expect(unpaidAsync.headers.has(EDGE_CACHE_SKIP_INVALIDATION_HEADER)).toBe(false);
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');

      const selectAsync = await ctx.jsonRequest('https://shop.example.com/api/orders', {
        method: 'POST',
        headers: mainBuyerAuth,
        body: JSON.stringify({
          product_id: selectProd.id,
          quantity: 1,
          contact_email: buyer.email,
          payment_method: 'epay',
          selected_card_id: selectableCard.id,
        }),
      });
      expect(selectAsync.status).toBe(200);
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/products')).toBe('HIT');

      const privAsync = await ctx.jsonRequest<{ payment_intent: { intent_no: string } }>(
        'https://alpha.shop.example.com/api/orders',
        {
          method: 'POST',
          headers: alphaBuyerAuth,
          body: JSON.stringify({
            product_id: privProdA.id,
            quantity: 1,
            contact_email: 'alpha-buyer@example.test',
            payment_method: 'epay',
          }),
        }
      );
      expect(privAsync.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');

      const simPrivPay = await ctx.jsonRequest(
        'https://alpha.shop.example.com/api/payments/sandbox/simulate-pay',
        {
          method: 'POST',
          body: JSON.stringify({ intent_no: privAsync.data.payment_intent.intent_no }),
        }
      );
      expect(simPrivPay.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/products')).toBe('HIT');

      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');
      const dupPay = await ctx.jsonRequest(
        'https://alpha.shop.example.com/api/payments/sandbox/simulate-pay',
        {
          method: 'POST',
          body: JSON.stringify({ intent_no: privAsync.data.payment_intent.intent_no }),
        }
      );
      expect(dupPay.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('HIT');

      const adminAuth = await ctx.adminHeaders();
      const [alphaDomain] = await ctx.db
        .insert(tenantDomains)
        .values({
          agentId: agentA.id,
          hostname: 'vip-alpha.custom.test',
          domainType: 'custom',
          status: 'pending_review',
        })
        .returning();
      expect(await cacheHeader('https://shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/bootstrap')).toBe('MISS');

      const updAgent = await ctx.jsonRequest(`https://shop.example.com/api/admin/agents/${agentA.id}`, {
        method: 'PUT',
        headers: adminAuth,
        body: JSON.stringify({ markup_percent: 15 }),
      });
      expect(updAgent.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://shop.example.com/api/storefront/bootstrap')).toBe('HIT');
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/bootstrap')).toBe('HIT');

      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('HIT');
      const authDom = await ctx.jsonRequest(
        `https://shop.example.com/api/admin/domains/${alphaDomain.id}/authorize`,
        { method: 'POST', headers: adminAuth, body: JSON.stringify({ action: 'approve' }) }
      );
      expect(authDom.status).toBe(200);
      expect(await cacheHeader('https://alpha.shop.example.com/api/storefront/bootstrap')).toBe('MISS');
      expect(await cacheHeader('https://shop.example.com/api/storefront/bootstrap')).toBe('HIT');
      expect(await cacheHeader('https://bravo.shop.example.com/api/storefront/bootstrap')).toBe('HIT');

      const topup = await ctx.jsonRequest<{ payment_intent: { intent_no: string } }>(
        'https://shop.example.com/api/account/recharge/intent',
        {
          method: 'POST',
          headers: mainBuyerAuth,
          body: JSON.stringify({ amount: 50, payment_method: 'epay' }),
        }
      );
      expect(topup.status).toBe(200);
      await ctx.jsonRequest('https://shop.example.com/api/payments/sandbox/simulate-pay', {
        method: 'POST',
        body: JSON.stringify({ intent_no: topup.data.payment_intent.intent_no }),
      });
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');

      const stripeBody = JSON.stringify({ id: 'evt_w42_ignore', type: 'payment_intent.created', data: {} });
      const ts = Math.floor(Date.now() / 1000);
      const stripeSig = await hmacSha256Hex('whsec_w42_secret', `${ts}.${stripeBody}`);
      const stripeRes = await ctx.request('https://shop.example.com/api/payments/webhook/stripe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Stripe-Signature': `t=${ts},v1=${stripeSig}` },
        body: stripeBody,
      });
      expect(stripeRes.status).toBe(200);
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');

      const maintRes = await ctx.jsonRequest('https://shop.example.com/api/admin/commerce/run-maintenance', {
        method: 'POST',
        headers: adminAuth,
      });
      expect(maintRes.status).toBe(200);
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');

      const createdSrc = await ctx.jsonRequest<{ id: number }>(
        'https://shop.example.com/api/admin/upstreams',
        {
          method: 'POST',
          headers: adminAuth,
          body: JSON.stringify({
            name: 'Mock Pending Source',
            adapter_type: 'mock_sandbox',
            base_url: 'https://mock-up.example.test',
            webhook_secret: 'wh-secret-wave42-hmac',
          }),
        }
      );
      expect(createdSrc.status).toBe(200);
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('MISS');
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');

      const [upOrd] = await ctx.db
        .insert(upstreamOrders)
        .values({
          localOrderNo: 'AH-W42-NONEXIST',
          idempotencyOutTradeNo: 'AH-W42-NONEXIST-A1',
          sourceId: createdSrc.data.id,
          upstreamOrderNo: 'MOCK-PENDING-STILL',
          status: 'pending',
          purpose: 'order_fulfill',
        })
        .returning();
      const whPayload = {
        out_trade_no: upOrd.idempotencyOutTradeNo,
        trade_no: 'MOCK-PENDING-STILL',
        status: 'pending',
        timestamp: Math.floor(Date.now() / 1000),
      };
      const whSig = await signUpstreamParams('hmac_sha256', whPayload, 'wh-secret-wave42-hmac');
      const webhookPending = await ctx.jsonRequest(
        `https://shop.example.com/api/webhooks/upstream/${createdSrc.data.id}`,
        { method: 'POST', body: JSON.stringify({ ...whPayload, sign: whSig }) }
      );
      expect(webhookPending.status).toBe(200);
      expect(await cacheHeader('https://shop.example.com/api/storefront/products')).toBe('HIT');
    } finally {
      ctx.close();
    }
  });
});
