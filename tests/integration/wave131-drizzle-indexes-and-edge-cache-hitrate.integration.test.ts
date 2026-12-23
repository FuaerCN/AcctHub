import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { desc, eq, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  orders,
  outboundWebhooks,
  paymentIntents,
  productCards,
  products,
  users,
} from '../../worker/db/schema/index';
import { listUsdtMatchCandidatesRepo } from '../../worker/domains/payment/payment.fulfill.repo';
import { computeWebhookHmacHex } from '../../worker/domains/webhooks/webhooks.callback.service';
import { outboundWebhookSecretScope, sealScopedVaultCredential } from '../../worker/infra/credential-storage';
import { sha256Hex } from '../../worker/infra/crypto';
import { resetEdgeCacheInFlightForTest } from '../../worker/infra/edge-cache';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp } from './helpers/test-app';

const baselineSqlPath = resolve(process.cwd(), 'migrations/0000_accthub_baseline.sql');

function explain(db: DatabaseSync, sqlText: string): string {
  const rows = db.prepare(`EXPLAIN QUERY PLAN ${sqlText}`).all() as Array<{ detail: string }>;
  return rows.map((r) => r.detail).join(' | ');
}

function installMemoryEdgeCache() {
  const store = new Map<string, Response>();
  const mockDefaultCache = {
    match: vi.fn(async (req: Request) => store.get(req.url)?.clone()),
    put: vi.fn(async (req: Request, res: Response) => {
      store.set(req.url, res.clone());
    }),
    delete: vi.fn(async (req: Request) => store.delete(req.url)),
  };
  vi.stubGlobal('caches', { default: mockDefaultCache });
  return { store, mockDefaultCache };
}

describe('Wave 131：分站混排目录与 USDT 迟到对账 5 条热查询零 TEMP B-TREE 升级 + 批采/回调边缘缓存精准失效', () => {
  afterEach(() => {
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    vi.unstubAllGlobals();
  });

  it('[W131-1] 分站自营混排目录（默认/分类/推荐）与 USDT 迟到转账对账（pending/recent-expired）5 条热查询全部零 SCAN、零 TEMP B-TREE、零 MULTI-INDEX OR', () => {
    const db = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
    try {
      db.exec(readFileSync(baselineSqlPath, 'utf8'));

      const cases: Array<[string, string, string]> = [
        [
          'storefront_subagent_default_catalog',
          'SELECT * FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id IN (0, 5) ORDER BY sort_order ASC, sales_count DESC, id ASC',
          'idx_products_active_sort',
        ],
        [
          'storefront_subagent_category_catalog',
          'SELECT * FROM products WHERE is_active = 1 AND is_hidden = 0 AND owner_agent_id IN (0, 5) AND category_id = 3 ORDER BY sort_order ASC, sales_count DESC, id ASC',
          'idx_products_cat_active',
        ],
        [
          'storefront_subagent_featured_catalog',
          'SELECT * FROM products WHERE is_active = 1 AND is_hidden = 0 AND is_featured = 1 AND owner_agent_id IN (0, 5) ORDER BY sort_order ASC, sales_count DESC, id ASC',
          'idx_products_featured',
        ],
        [
          'usdt_l3_pending_candidates',
          "SELECT * FROM payment_intents WHERE currency = 'USDT' AND provider IN ('usdt_trc20', 'usdt_bep20', 'usdt_erc20') AND status = 'pending' ORDER BY id ASC LIMIT 120",
          'idx_payment_intents_usdt_pending',
        ],
        [
          'usdt_l3_recent_expired_candidates',
          "SELECT * FROM payment_intents WHERE currency = 'USDT' AND provider IN ('usdt_trc20', 'usdt_bep20', 'usdt_erc20') AND status = 'expired' AND expires_at >= datetime('now', '-2 hours') ORDER BY expires_at ASC, id ASC LIMIT 120",
          'idx_payment_intents_usdt_expired',
        ],
      ];

      for (const [name, sqlText, expectedIdx] of cases) {
        const plan = explain(db, sqlText);
        expect(plan, `[${name}] plan=${plan}`).toContain(expectedIdx);
        expect(plan, `[${name}] should not SCAN: ${plan}`).not.toContain('SCAN ');
        expect(plan, `[${name}] should not use TEMP B-TREE: ${plan}`).not.toContain('TEMP B-TREE');
        expect(plan, `[${name}] should not use MULTI-INDEX OR: ${plan}`).not.toContain('MULTI-INDEX');
      }
    } finally {
      db.close();
    }
  });

  it('[W131-2] listUsdtMatchCandidatesRepo 拆分双部分索引并行查询仅返回 pending 与 2 小时内 expired USDT 支付单并按 id 升序去重', async () => {
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const insertIntent = async (
        intentNo: string,
        provider: string,
        currency: string,
        status: string,
        expiresExpr: ReturnType<typeof sql>
      ) => {
        const [row] = await ctx.db
          .insert(paymentIntents)
          .values({
            intentNo,
            bizType: 'order',
            bizRef: `ORD-${intentNo}`,
            provider,
            currency,
            amountCny: 72.5,
            payAmount: 10.01,
            qrContent: 'TTestUsdtAddr123',
            status,
            expiresAt: expiresExpr as unknown as string,
          })
          .returning({ id: paymentIntents.id });
        return row.id;
      };

      const idPendingTrc = await insertIntent(
        'PI-W131-PENDING-TRC',
        'usdt_trc20',
        'USDT',
        'pending',
        sql`datetime('now', '+20 minutes')`
      );
      const idRecentExpiredBep = await insertIntent(
        'PI-W131-EXPIRED-RECENT',
        'usdt_bep20',
        'USDT',
        'expired',
        sql`datetime('now', '-45 minutes')`
      );
      await insertIntent(
        'PI-W131-EXPIRED-OLD',
        'usdt_erc20',
        'USDT',
        'expired',
        sql`datetime('now', '-5 hours')`
      );
      await insertIntent(
        'PI-W131-PAID-USDT',
        'usdt_trc20',
        'USDT',
        'paid',
        sql`datetime('now', '+10 minutes')`
      );
      await insertIntent(
        'PI-W131-STRIPE-EXPIRED',
        'stripe',
        'CNY',
        'expired',
        sql`datetime('now', '-10 minutes')`
      );

      const candidates = await listUsdtMatchCandidatesRepo(ctx.db);
      expect(candidates.map((c) => c.id)).toEqual([idPendingTrc, idRecentExpiredBep]);
      expect(candidates.map((c) => c.intent_no)).toEqual(['PI-W131-PENDING-TRC', 'PI-W131-EXPIRED-RECENT']);
    } finally {
      ctx.close();
    }
  });

  it('[W131-3] POST /api/v1/reseller/order 首次下单扣库存刷新 catalog 缓存，同 Idempotency-Key 幂等重放不误失效边缘缓存', async () => {
    installMemoryEdgeCache();
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const regRes = await ctx.request('https://shop.example.com/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'reseller-w131@example.com',
          password: 'ResellerW131#Pass',
          display_name: 'Reseller W131',
        }),
      });
      expect(regRes.status).toBe(200);
      const regBody = (await regRes.json()) as { user: { id: number } };

      let [tierRow] = await ctx.db
        .select({ id: agentTiers.id })
        .from(agentTiers)
        .orderBy(desc(agentTiers.levelRank))
        .limit(1);
      if (!tierRow) {
        [tierRow] = await ctx.db
          .insert(agentTiers)
          .values({
            code: 'w131_tier',
            name: 'W131 Tier',
            minRecharge: 0,
            discountRate: 0.9,
            levelRank: 1,
          })
          .returning({ id: agentTiers.id });
      }
      await ctx.db.update(users).set({ role: 'agent', balance: 500 }).where(eq(users.id, regBody.user.id));

      const rawApiKey = 'ah_w131_reseller_key_001';
      await ctx.db.insert(agents).values({
        userId: regBody.user.id,
        slug: 'w131reseller',
        brandName: 'W131 Reseller',
        tierId: tierRow.id,
        status: 'active',
        apiKey: rawApiKey,
        apiKeyHash: await sha256Hex(rawApiKey),
        apiIpWhitelist: '1.2.3.4',
      });

      const [groupRow] = await ctx.db
        .insert(categoryGroups)
        .values({ slug: 'w131-group', name: 'W131 Group', isActive: 1 })
        .returning({ id: categoryGroups.id });
      const [catRow] = await ctx.db
        .insert(categories)
        .values({ groupId: groupRow.id, slug: 'w131-cat', name: 'W131 Cat', isActive: 1 })
        .returning({ id: categories.id });
      const [prodRow] = await ctx.db
        .insert(products)
        .values({
          ownerAgentId: 0,
          categoryId: catRow.id,
          slug: 'w131-prod',
          title: 'W131 Product',
          basePrice: 20,
          costPrice: 10,
          specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 20, cost_price: 10 }]),
          isActive: 1,
          isHidden: 0,
          isFeatured: 1,
        })
        .returning({ id: products.id });
      await ctx.db.insert(productCards).values([
        {
          ownerAgentId: 0,
          productId: prodRow.id,
          specId: 'default',
          cardContent: 'W131-CARD-01',
          status: 'available',
        },
        {
          ownerAgentId: 0,
          productId: prodRow.id,
          specId: 'default',
          cardContent: 'W131-CARD-02',
          status: 'available',
        },
      ]);

      // 预热 catalog 边缘缓存
      const c1 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(c1.status).toBe(200);
      expect(c1.headers.get('X-Edge-Cache')).toBe('MISS');
      const c2 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(c2.status).toBe(200);
      expect(c2.headers.get('X-Edge-Cache')).toBe('HIT');

      // 首次批采下单：扣减库存并精准刷新 catalog 缓存
      const orderPayload = JSON.stringify({ product_id: prodRow.id, quantity: 1 });
      const o1 = await ctx.request('https://shop.example.com/api/v1/reseller/order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': rawApiKey,
          'CF-Connecting-IP': '1.2.3.4',
          'Idempotency-Key': 'w131-idem-001',
        },
        body: orderPayload,
      });
      expect(o1.status, await o1.clone().text()).toBe(200);
      const o1Body = (await o1.json()) as { order_no: string };
      expect(o1Body.order_no).toBeTruthy();

      const c3 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(c3.status).toBe(200);
      expect(c3.headers.get('X-Edge-Cache')).toBe('MISS');
      const c4 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(c4.status).toBe(200);
      expect(c4.headers.get('X-Edge-Cache')).toBe('HIT');

      // 同 Idempotency-Key 幂等重放：零库存变动，不误失效 storefront catalog 边缘缓存
      const o2 = await ctx.request('https://shop.example.com/api/v1/reseller/order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-API-Key': rawApiKey,
          'CF-Connecting-IP': '1.2.3.4',
          'Idempotency-Key': 'w131-idem-001',
        },
        body: orderPayload,
      });
      expect(o2.status).toBe(200);
      const o2Body = (await o2.json()) as { order_no: string };
      expect(o2Body.order_no).toBe(o1Body.order_no);

      const c5 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(c5.status).toBe(200);
      expect(c5.headers.get('X-Edge-Cache')).toBe('HIT');
    } finally {
      ctx.close();
    }
  });

  it('[W131-4] POST /api/webhooks/fulfill-callback 交付主站订单时仅通过服务层单次精准刷新 catalog（跳过外层重复失效并清理内部响应头），重放请求不破坏缓存命中', async () => {
    installMemoryEdgeCache();
    const ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    try {
      const [groupRow] = await ctx.db
        .insert(categoryGroups)
        .values({ slug: 'w131-wh-group', name: 'W131 WH Group', isActive: 1 })
        .returning({ id: categoryGroups.id });
      const [catRow] = await ctx.db
        .insert(categories)
        .values({ groupId: groupRow.id, slug: 'w131-wh-cat', name: 'W131 WH Cat', isActive: 1 })
        .returning({ id: categories.id });
      const [platProd] = await ctx.db
        .insert(products)
        .values({
          ownerAgentId: 0,
          categoryId: catRow.id,
          slug: 'w131-plat-prod',
          title: 'W131 Platform Product',
          basePrice: 30,
          costPrice: 10,
          specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 30, cost_price: 10 }]),
          isActive: 1,
          isHidden: 0,
        })
        .returning({ id: products.id });

      const orderNo = 'ORD-W131-PLAT-001';
      await ctx.db.insert(orders).values({
        orderNo,
        publicOrderNo: 'PUB-W131-PLAT-001',
        productOwnerAgentId: 0,
        productId: platProd.id,
        productTitle: 'W131 Platform Product',
        specId: 'default',
        specName: '默认规格',
        quantity: 1,
        unitPrice: 30,
        totalAmount: 30,
        contactEmail: 'buyer-w131@example.com',
        status: 'paid',
        paymentMethod: 'balance',
        fulfillmentSource: 'webhook',
      });

      const whSecret = 'w131_wh_secret_0123456789abcdef';
      const sealedSecret = await sealScopedVaultCredential(ctx.env, outboundWebhookSecretScope(0), whSecret);
      await ctx.db.insert(outboundWebhooks).values({
        ownerAgentId: 0,
        name: 'W131 Callback Hook',
        url: 'https://hook.example.test/fulfill',
        secretEnc: sealedSecret,
        eventsJson: JSON.stringify(['order.paid']),
        allowFulfillOverride: 1,
        enabled: 1,
      });

      // 预热主站 catalog 与 bootstrap 边缘缓存
      const cat1 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(cat1.headers.get('X-Edge-Cache')).toBe('MISS');
      const cat2 = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(cat2.headers.get('X-Edge-Cache')).toBe('HIT');

      const boot1 = await ctx.request('https://shop.example.com/api/storefront/bootstrap');
      expect(boot1.headers.get('X-Edge-Cache')).toBe('MISS');
      const boot2 = await ctx.request('https://shop.example.com/api/storefront/bootstrap');
      expect(boot2.headers.get('X-Edge-Cache')).toBe('HIT');

      // 发送合法 HMAC 签名回调交付主站订单
      const rawBody = JSON.stringify({
        order_no: orderNo,
        delivered_payload: 'PLAT-ACCOUNT:pass123',
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const sig = await computeWebhookHmacHex(whSecret, ts, rawBody);
      const cbRes = await ctx.request('https://shop.example.com/api/webhooks/fulfill-callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AcctHub-Timestamp': ts,
          'X-AcctHub-Signature': `sha256=${sig}`,
        },
        body: rawBody,
      });
      expect(cbRes.status, await cbRes.clone().text()).toBe(200);
      // 内部跳失效标记头应由中间件消费并剥离，不外泄给客户端
      expect(cbRes.headers.get('X-Edge-Cache-Skip-Invalidation')).toBeNull();

      // catalog 精准刷新（MISS），bootstrap 不受波及（保持 HIT）
      const catAfter = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(catAfter.status).toBe(200);
      expect(catAfter.headers.get('X-Edge-Cache')).toBe('MISS');
      const catRewarm = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(catRewarm.headers.get('X-Edge-Cache')).toBe('HIT');

      const bootAfter = await ctx.request('https://shop.example.com/api/storefront/bootstrap');
      expect(bootAfter.status).toBe(200);
      expect(bootAfter.headers.get('X-Edge-Cache')).toBe('HIT');

      // 重放同一回调被 409 拦截，catalog 缓存保持 HIT
      const replayRes = await ctx.request('https://shop.example.com/api/webhooks/fulfill-callback', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-AcctHub-Timestamp': ts,
          'X-AcctHub-Signature': `sha256=${sig}`,
        },
        body: rawBody,
      });
      expect(replayRes.status).toBe(409);

      const catAfterReplay = await ctx.request('https://shop.example.com/api/storefront/products');
      expect(catAfterReplay.headers.get('X-Edge-Cache')).toBe('HIT');
    } finally {
      ctx.close();
    }
  });
});
