import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agentProductOverrides,
  agentProductPrices,
  agents,
  agentTiers,
  announcements,
  categories,
  categoryGroups,
  coupons,
  groupBuySessions,
  helpArticles,
  paymentPlugins,
  productCards,
  products,
  productUpstreamBindings,
  restockSubscriptions,
  siteSettings,
  upstreamSources,
  users,
} from '../../worker/db/schema/index';
import { resolveBundleStockAndTitlesBatch } from '../../worker/domains/commerce/bundle.service';
import * as fulfillmentRepo from '../../worker/domains/fulfillment/fulfillment.repo';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { createDb } from '../../worker/infra/db';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('B2 垂直领域集成测试：Catalog 与 Storefront 前台商城（真实 SQLite/D1 + Drizzle）', () => {
  let ctx: TestAppContext;
  let productId: number;
  let hiddenProductId: number;
  let agentId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();

    // 写入全站配置（故意混入敏感总控项验证脱敏）
    await ctx.db.insert(siteSettings).values([
      { key: 'brand_name', value: 'AcctHub 主站' },
      { key: 'ai_api_key', value: 'sk-secret-must-not-leak' },
      { key: 'cf_saas_api_token', value: 'cf-secret-must-not-leak' },
      { key: 'notify_webhook_url', value: 'https://internal.hook/secret' },
    ]);

    // 写入分组与分类
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai-tools', name: 'AI 工具', nameEn: 'AI Tools', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'claude', name: 'Claude 专区', nameEn: 'Claude', sortOrder: 1 })
      .returning();

    // 写入代理等级、店主用户与分站
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'gold',
        name: '金牌代理',
        levelRank: 1,
        minRecharge: 100,
        discountRate: 0.85,
      })
      .returning();

    const [owner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'partner@accthub.dev',
        displayName: 'Partner',
        passwordHash: await hashPassword('Partner123!'),
        role: 'agent',
      })
      .returning();

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: owner.id,
        tierId: tier.id,
        slug: 'beta',
        brandName: 'Beta 严选小店',
        brandTagline: 'Beta 专属副标题',
        markupPercent: 20,
        apiKey: 'ah_agent_beta_test_key',
        status: 'active',
      })
      .returning();
    agentId = agent.id;

    // 写入 2 件商品（含成本价 cost_price 验证前端脱敏，以及 translations_json 5语种数据）
    const [prod1, prod2] = await ctx.db
      .insert(products)
      .values([
        {
          categoryId: cat.id,
          slug: 'claude-pro-seat',
          title: 'Claude Pro 独享席位',
          titleEn: 'Claude Pro Dedicated Seat',
          subtitle: '稳定编程与深度推理',
          basePrice: 100,
          costPrice: 62,
          stockMode: 'cards',
          tagsJson: JSON.stringify(['编程', '独享']),
          translationsJson: JSON.stringify({ ja: { title: 'Claude Pro 専用' } }),
          specsJson: JSON.stringify([
            { id: 'month', name: '月卡', price: 100, cost_price: 62, original_price: 150 },
            { id: 'quarter', name: '季卡', price: 280, cost_price: 180 },
          ]),
          isFeatured: 1,
          isActive: 1,
          salesCount: 120,
        },
        {
          categoryId: cat.id,
          slug: 'hidden-by-beta',
          title: '仅主站销售测试商品',
          basePrice: 50,
          stockMode: 'manual',
          manualStock: 20,
          specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: 50 }]),
          isFeatured: 1,
          isActive: 1,
          salesCount: 10,
        },
      ])
      .returning();
    productId = prod1.id;
    hiddenProductId = prod2.id;

    // 写入本地卡密（月卡 2 张，季卡 1 张）
    await ctx.db.insert(productCards).values([
      { productId: prod1.id, specId: 'month', cardContent: 'CARD-M-1', status: 'available' },
      { productId: prod1.id, specId: 'month', cardContent: 'CARD-M-2', status: 'available' },
      { productId: prod1.id, specId: 'quarter', cardContent: 'CARD-Q-1', status: 'available' },
      { productId: prod1.id, specId: 'month', cardContent: 'CARD-SOLD', status: 'sold' },
    ]);

    // 写入健康上游源（余额 ¥300，单价 ¥60 -> 最多可买 5 件，绑定库存 8 -> 取 min(8,5)=5）
    const [src] = await ctx.db
      .insert(upstreamSources)
      .values({
        name: '测试上游',
        cachedBalance: 300,
        status: 'active',
      })
      .returning();
    await ctx.db.insert(productUpstreamBindings).values({
      productId: prod1.id,
      specId: 'month',
      sourceId: src.id,
      upstreamItemId: 'up-claude-1',
      fulfillmentMode: 'local_first',
      cachedCost: 60,
      cachedStock: 8,
      isEnabled: 1,
      circuitBrokenReason: '',
    });

    // 分站 Beta：隐藏第 2 件商品、覆写第 1 件标题，并仅给 month 规格设自定义价 ¥138（季卡沿用 +20% 加价）
    await ctx.db.insert(agentProductOverrides).values([
      { agentId: agent.id, productId: prod1.id, isListed: 1, customTitle: 'Beta 定制 Claude Pro' },
      { agentId: agent.id, productId: prod2.id, isListed: 0 },
    ]);
    await ctx.db.insert(agentProductPrices).values({
      agentId: agent.id,
      productId: prod1.id,
      specId: 'month',
      customPrice: 138,
    });

    // 公告、帮助文档、支付插件、优惠券
    await ctx.db.insert(announcements).values([
      { ownerAgentId: 0, audience: 'storefront', title: '主站公告', content: '主站内容', isActive: 1 },
      {
        ownerAgentId: agent.id,
        audience: 'storefront',
        title: 'Beta 专属公告',
        content: '分站内容',
        isActive: 1,
      },
    ]);
    await ctx.db.insert(helpArticles).values({
      category: '入门',
      title: '如何使用 2FA',
      content: '操作步骤...',
      translationsJson: JSON.stringify({ en: { title: 'How to use 2FA' } }),
      isActive: 1,
    });
    await ctx.db.insert(paymentPlugins).values({
      id: 'epay',
      name: '易支付',
      description: '支付宝/微信',
      enabled: 1,
    });
    await ctx.db.insert(coupons).values([
      {
        code: 'SAVE20',
        name: '立减 20',
        discountType: 'fixed',
        discountValue: 20,
        minOrderAmount: 100,
        maxUses: 10,
        usedCount: 0,
        isActive: 1,
      },
      {
        code: 'EXPIRED10',
        name: '已过期券',
        discountType: 'fixed',
        discountValue: 10,
        minOrderAmount: 0,
        maxUses: 10,
        usedCount: 0,
        expiresAt: '2020-01-01T00:00:00Z',
        isActive: 1,
      },
    ]);
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. /bootstrap 严格脱敏总控密钥、实现分站白牌与隐藏商品计数隔离', async () => {
    const mainBoot = await ctx.jsonRequest<{
      settings: Record<string, string>;
      counts: { all: number; featured: number };
      announcements: Array<{ title: string }>;
    }>('/api/storefront/bootstrap?nocache=1');
    expect(mainBoot.status).toBe(200);
    expect(mainBoot.data.settings.brand_name).toBe('AcctHub 主站');
    expect(mainBoot.data.settings.ai_api_key).toBeUndefined();
    expect(mainBoot.data.settings.cf_saas_api_token).toBeUndefined();
    expect(mainBoot.data.settings.notify_webhook_url).toBeUndefined();
    expect(mainBoot.data.counts.all).toBe(2);
    expect(mainBoot.data.announcements[0].title).toBe('主站公告');

    // 子分站域名访问：隐藏商品从 counts 剔除，且品牌与公告完全隔离
    const subBoot = await ctx.jsonRequest<{
      settings: Record<string, string>;
      counts: { all: number };
      announcements: Array<{ title: string }>;
    }>('http://beta.localhost/api/storefront/bootstrap?nocache=1');
    expect(subBoot.status).toBe(200);
    expect(subBoot.data.settings.brand_name).toBe('Beta 严选小店');
    expect(subBoot.data.counts.all).toBe(1);
    expect(subBoot.data.announcements[0].title).toBe('Beta 专属公告');
  });

  it('2. /products 与 /products/:idOrSlug 准确合并本地+上游库存、应用多规格自定义定价并脱敏 cost_price', async () => {
    // 主站列表：总可用库存 = 本地 3 张 + 上游按余额可购 5 张 = 8
    const list = await ctx.jsonRequest<{
      items: Array<{
        id: number;
        slug: string;
        available_stock: number;
        translations_json: string;
        specs: Array<{ id: string; price: number; cost_price?: number }>;
      }>;
    }>('/api/storefront/products?category=claude&nocache=1');
    expect(list.status).toBe(200);
    expect(list.data.items.length).toBe(2);
    const claude = list.data.items.find((i) => i.slug === 'claude-pro-seat');
    expect(claude).toBeTruthy();
    expect(claude?.available_stock).toBe(8);
    expect(claude?.translations_json).toContain('Claude Pro 専用');
    expect(claude?.specs[0].cost_price).toBeUndefined();

    // 子分站详情：月卡走定制价 ¥138，季卡走 +20% 加价 280 * 1.2 = ¥336，标题被覆写
    const subDetail = await ctx.jsonRequest<{
      product: {
        title: string;
        specs: Array<{ id: string; price: number }>;
        spec_stock: Record<string, number>;
      };
    }>(`http://beta.localhost/api/storefront/products/${productId}`);
    expect(subDetail.status).toBe(200);
    expect(subDetail.data.product.title).toBe('Beta 定制 Claude Pro');
    expect(subDetail.data.product.specs.find((s) => s.id === 'month')?.price).toBe(138);
    expect(subDetail.data.product.specs.find((s) => s.id === 'quarter')?.price).toBe(336);
    expect(subDetail.data.product.spec_stock.month).toBe(7); // 本地 2 + 上游 5
    expect(subDetail.data.product.spec_stock.quarter).toBe(1); // 本地 1

    // 分站下架商品详情返回 404
    const hiddenDetail = await ctx.jsonRequest(
      `http://beta.localhost/api/storefront/products/${hiddenProductId}`
    );
    expect(hiddenDetail.status).toBe(404);
  });

  it('3. 智能导购、帮助中心、优惠券预检与缺货订阅幂等闭环', async () => {
    const match = await ctx.jsonRequest<{ items: Array<{ slug: string }> }>(
      '/api/storefront/concierge/match',
      { method: 'POST', body: JSON.stringify({ prompt: '我要写代码用 claude' }) }
    );
    expect(match.status).toBe(200);
    expect(match.data.items[0].slug).toBe('claude-pro-seat');

    const help = await ctx.jsonRequest<{ articles: Array<{ title: string; translations_json: string }> }>(
      '/api/storefront/help'
    );
    expect(help.status).toBe(200);
    expect(help.data.articles[0].translations_json).toContain('How to use 2FA');

    // 优惠券预检：满额通过 / 门槛不足 400 / 已过期 400 / 不存在 404
    const okCoupon = await ctx.jsonRequest<{ discount_amount: number; final_amount: number }>(
      '/api/storefront/coupons/validate',
      { method: 'POST', body: JSON.stringify({ code: 'save20', subtotal: 120 }) }
    );
    expect(okCoupon.status).toBe(200);
    expect(okCoupon.data.discount_amount).toBe(20);
    expect(okCoupon.data.final_amount).toBe(100);

    const lowSub = await ctx.jsonRequest('/api/storefront/coupons/validate', {
      method: 'POST',
      body: JSON.stringify({ code: 'SAVE20', subtotal: 50 }),
    });
    expect(lowSub.status).toBe(400);

    const expired = await ctx.jsonRequest('/api/storefront/coupons/validate', {
      method: 'POST',
      body: JSON.stringify({ code: 'EXPIRED10', subtotal: 50 }),
    });
    expect(expired.status).toBe(400);

    // 缺货提醒：重复订阅走 ON CONFLICT DO UPDATE 幂等，数据库仅存 1 条记录
    const sub1 = await ctx.jsonRequest('http://beta.localhost/api/storefront/restock-subscribe', {
      method: 'POST',
      body: JSON.stringify({ product_id: productId, spec_id: 'month', email: 'Wait@Example.com' }),
    });
    const sub2 = await ctx.jsonRequest('http://beta.localhost/api/storefront/restock-subscribe', {
      method: 'POST',
      body: JSON.stringify({ product_id: productId, spec_id: 'month', email: 'wait@example.com' }),
    });
    expect(sub1.status).toBe(200);
    expect(sub2.status).toBe(200);

    const rows = await ctx.db
      .select()
      .from(restockSubscriptions)
      .where(eq(restockSubscriptions.email, 'wait@example.com'));
    expect(rows.length).toBe(1);
    expect(rows[0].siteAgentId).toBe(agentId);
  });

  it('4. Storefront 加固：停用分站屏蔽 help/coupons/restock 且私有商品 original_price 不重复加价', async () => {
    // 1) 开启全局及分站自有收款与私有商品能力，新建私有商品（markupPercent = 20），校验详情页 original_price 不被叠加 +20%
    await ctx.db
      .insert(siteSettings)
      .values([
        { key: 'saas_allow_private_products_global', value: '1' },
        { key: 'saas_allow_own_payment_global', value: '1' },
      ])
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: '1' },
      });
    await ctx.db
      .update(agents)
      .set({ allowOwnPaymentOverride: 1, allowPrivateProductsOverride: 1 })
      .where(eq(agents.id, agentId));
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [priv] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: agentId,
        categoryId: cat.id,
        slug: 'beta-private-item',
        title: 'Beta 私有自营商品',
        basePrice: 100,
        originalPrice: 150,
        stockMode: 'manual_stock',
        manualStock: 5,
        specsJson: JSON.stringify([{ id: 's1', name: '标准', price: 100, original_price: 150 }]),
        isActive: 1,
      })
      .returning();

    const privDetail = await ctx.jsonRequest<{
      product: {
        original_price: number | null;
        specs: Array<{ price: number; original_price?: number | null }>;
      };
    }>(`http://beta.localhost/api/storefront/products/${priv.id}`);
    expect(privDetail.status).toBe(200);
    expect(privDetail.data.product.original_price).toBe(150);
    expect(privDetail.data.product.specs[0].price).toBe(100);
    expect(privDetail.data.product.specs[0].original_price).toBe(150);

    // 2) 将分站设为 suspended，验证 help / coupons/validate / restock-subscribe 全部被 assertTenantActive 拦截返回 403
    await ctx.db.update(agents).set({ status: 'suspended' }).where(eq(agents.id, agentId));

    const suspendedHelp = await ctx.jsonRequest('http://beta.localhost/api/storefront/help');
    expect(suspendedHelp.status).toBe(403);

    const suspendedCoupon = await ctx.jsonRequest('http://beta.localhost/api/storefront/coupons/validate', {
      method: 'POST',
      body: JSON.stringify({ code: 'SAVE20', subtotal: 120 }),
    });
    expect(suspendedCoupon.status).toBe(403);

    const suspendedRestock = await ctx.jsonRequest('http://beta.localhost/api/storefront/restock-subscribe', {
      method: 'POST',
      body: JSON.stringify({ product_id: productId, spec_id: 'month', email: 'test@example.com' }),
    });
    expect(suspendedRestock.status).toBe(403);
  });

  it('5. 套餐库存批量聚合优化：精确核算多套餐/循环卡密/下架子商品，且列表接口零 N+1 查库', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [childA, childB, childInactive] = await ctx.db
      .insert(products)
      .values([
        {
          categoryId: cat.id,
          slug: 'bundle-child-a',
          title: '子商品A',
          basePrice: 20,
          stockMode: 'cards',
          isActive: 1,
        },
        {
          categoryId: cat.id,
          slug: 'bundle-child-b-loop',
          title: '子商品B循环',
          basePrice: 30,
          stockMode: 'cards',
          isActive: 1,
        },
        {
          categoryId: cat.id,
          slug: 'bundle-child-c-off',
          title: '子商品C下架',
          basePrice: 15,
          stockMode: 'cards',
          isActive: 0,
        },
      ])
      .returning();

    await ctx.db.insert(productCards).values([
      { productId: childA.id, specId: 'default', cardContent: 'CA-1', status: 'available' },
      { productId: childA.id, specId: 'default', cardContent: 'CA-2', status: 'available' },
      { productId: childA.id, specId: 'default', cardContent: 'CA-3', status: 'available' },
      { productId: childA.id, specId: 'default', cardContent: 'CA-4', status: 'available' },
      { productId: childA.id, specId: 'default', cardContent: 'CA-5', status: 'available' },
      { productId: childB.id, specId: 'default', cardContent: 'CB-LOOP', status: 'available', isLoop: 1 },
      { productId: childInactive.id, specId: 'default', cardContent: 'CC-1', status: 'available' },
    ]);

    const [bundleOk, bundleDisabled] = await ctx.db
      .insert(products)
      .values([
        {
          categoryId: cat.id,
          slug: 'bundle-pack-ok',
          title: '双子项热销套餐',
          basePrice: 80,
          stockMode: 'cards',
          bundleItemsJson: JSON.stringify([
            { product_id: childA.id, spec_id: 'default', quantity: 2 },
            { product_id: childB.id, spec_id: 'default', quantity: 3 },
          ]),
          isActive: 1,
        },
        {
          categoryId: cat.id,
          slug: 'bundle-pack-off',
          title: '含下架子商品套餐',
          basePrice: 50,
          stockMode: 'cards',
          bundleItemsJson: JSON.stringify([
            { product_id: childA.id, spec_id: 'default', quantity: 1 },
            { product_id: childInactive.id, spec_id: 'default', quantity: 1 },
          ]),
          isActive: 1,
        },
      ])
      .returning();

    const singleSpy = vi.spyOn(fulfillmentRepo, 'countAvailableCardsForSpec');
    const batchSpy = vi.spyOn(fulfillmentRepo, 'countAvailableCardsForSpecsBatchRepo');
    try {
      const listRes = await ctx.jsonRequest<{
        items: Array<{
          id: number;
          slug: string;
          available_stock: number;
          bundle_items: Array<{ product_id: number; title: string; available_stock: number }>;
        }>;
      }>('/api/storefront/products?category=all&nocache=1');
      expect(listRes.status).toBe(200);

      const okItem = listRes.data.items.find((i) => i.id === bundleOk.id);
      const offItem = listRes.data.items.find((i) => i.id === bundleDisabled.id);
      // childA=5(需2) -> 2套; childB 循环=999(需3) -> 333套 => min=2
      expect(okItem?.available_stock).toBe(2);
      expect(okItem?.bundle_items.find((b) => b.product_id === childB.id)?.available_stock).toBe(999);
      // 含下架子商品 childInactive -> 整套归 0
      expect(offItem?.available_stock).toBe(0);
      expect(offItem?.bundle_items.find((b) => b.product_id === childInactive.id)?.available_stock).toBe(0);

      // 验证零 N+1：单条查库 0 次，批量聚合仅执行 1 次
      expect(singleSpy).toHaveBeenCalledTimes(0);
      expect(batchSpy).toHaveBeenCalledTimes(1);
    } finally {
      singleSpy.mockRestore();
      batchSpy.mockRestore();
    }
  });

  it('6. Cloudflare D1 100 绑定参数硬上限校验：150 个去重子商品 ID 批量聚合 0 报错且套数标题精准', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);

    // 1. 构造严格模拟 Cloudflare D1 100 绑定参数上限的 D1 代理
    const wrapStmt = (stmt: D1PreparedStatement): D1PreparedStatement => {
      const proxy: D1PreparedStatement = {
        bind(...values: unknown[]): D1PreparedStatement {
          if (values.length > 100) {
            throw new Error(`D1_ERROR: too many SQL variables (got ${values.length}, max 100)`);
          }
          return wrapStmt(stmt.bind(...values));
        },
        first: (<T = unknown>(colName?: string) =>
          colName !== undefined ? stmt.first<T>(colName) : stmt.first<T>()) as D1PreparedStatement['first'],
        all: <T = Record<string, unknown>>() => stmt.all<T>(),
        run: <T = Record<string, unknown>>() => stmt.run<T>(),
        raw: ((options?: { columnNames?: boolean }) =>
          options?.columnNames === true
            ? stmt.raw({ columnNames: true })
            : stmt.raw({ columnNames: false })) as D1PreparedStatement['raw'],
      };
      return proxy;
    };
    const strictD1: D1Database = {
      prepare: (query: string) => wrapStmt(ctx.d1.prepare(query)),
      batch: <T = unknown>(statements: D1PreparedStatement[]) => ctx.d1.batch<T>(statements),
      exec: (query: string) => ctx.d1.exec(query),
      withSession: (constraint?: string) => ctx.d1.withSession(constraint),
      dump: () => ctx.d1.dump(),
    };
    const strictDb = createDb(strictD1);

    // 2. 分批写入 150 个子商品与对应可用卡密
    const childProducts: Array<{ id: number; title: string }> = [];
    for (let batchStart = 0; batchStart < 150; batchStart += 15) {
      const prodValues = Array.from({ length: 15 }, (_, idx) => {
        const n = batchStart + idx + 1;
        return {
          categoryId: cat.id,
          slug: `d1-limit-child-${n}`,
          title: `D1分片子商品-${n}`,
          basePrice: 10,
          stockMode: 'cards',
          isActive: 1,
        };
      });
      const inserted = await ctx.db
        .insert(products)
        .values(prodValues)
        .returning({ id: products.id, title: products.title });
      childProducts.push(...inserted);
    }
    expect(childProducts).toHaveLength(150);

    // 为第 1..149 个子商品各插 2 张卡密（最后 1 个插 1 张循环卡密 = 999 库存）
    const cardRows: Array<{
      productId: number;
      specId: string;
      cardContent: string;
      status: string;
      isLoop: number;
    }> = [];
    for (let idx = 0; idx < childProducts.length; idx++) {
      const child = childProducts[idx];
      if (idx === childProducts.length - 1) {
        cardRows.push({
          productId: child.id,
          specId: 'default',
          cardContent: `D1-LOOP-${child.id}`,
          status: 'available',
          isLoop: 1,
        });
      } else {
        cardRows.push(
          {
            productId: child.id,
            specId: 'default',
            cardContent: `D1-C1-${child.id}`,
            status: 'available',
            isLoop: 0,
          },
          {
            productId: child.id,
            specId: 'default',
            cardContent: `D1-C2-${child.id}`,
            status: 'available',
            isLoop: 0,
          }
        );
      }
    }
    for (let i = 0; i < cardRows.length; i += 20) {
      await ctx.db.insert(productCards).values(cardRows.slice(i, i + 20));
    }

    // 3. 在 strictDb 下直接调用 countAvailableCardsForSpecsBatchRepo（传 150 个去重 ID，外加重复 ID 验证去重）
    const all150Ids = childProducts.map((p) => p.id);
    const cardCountMap = await fulfillmentRepo.countAvailableCardsForSpecsBatchRepo(strictDb, [
      ...all150Ids,
      all150Ids[0],
      all150Ids[149],
    ]);
    expect(cardCountMap.size).toBe(150);
    expect(cardCountMap.get(`0:${all150Ids[0]}:default`)).toBe(2);
    expect(cardCountMap.get(`0:${all150Ids[149]}:default`)).toBe(999);

    // 4. 构造 15 个套餐（共覆盖全部 150 个去重子商品 ID），经由 strictDb 调用 resolveBundleStockAndTitlesBatch
    const bundlesMap = new Map<number, Array<{ product_id: number; spec_id: string; quantity: number }>>();
    for (let b = 0; b < 15; b++) {
      const slice = childProducts.slice(b * 10, (b + 1) * 10);
      bundlesMap.set(
        9000 + b,
        slice.map((c, idx) => ({
          product_id: c.id,
          spec_id: 'default',
          // 最后一个套餐含第 150 个循环子商品（need=3 -> 333套，其余9个各2张 need=1 -> 2套）；第 1 个套餐第一项 need=2 -> 1套
          quantity: b === 0 && idx === 0 ? 2 : b === 14 && idx === 9 ? 3 : 1,
        }))
      );
    }

    const batchRes = await resolveBundleStockAndTitlesBatch(strictDb, bundlesMap);
    expect(batchRes.size).toBe(15);
    expect(batchRes.get(9000)?.maxSets).toBe(1);
    expect(batchRes.get(9001)?.maxSets).toBe(2);
    expect(batchRes.get(9014)?.maxSets).toBe(2);
    const lastBundleItems = batchRes.get(9014)?.items ?? [];
    expect(lastBundleItems).toHaveLength(10);
    expect(lastBundleItems[9]?.title).toBe('D1分片子商品-150');
    expect(lastBundleItems[9]?.available_stock).toBe(999);
    const totalTitles = Array.from(batchRes.values()).flatMap((v) => v.items.map((i) => i.title));
    expect(new Set(totalTitles).size).toBe(150);
  });

  it('7. 分站含划线价多规格秒杀期下发 pre_flash_price 且分站 member_price 受拿货底价钳位，展示价与下单实收 100% 一致', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const futureEnd = new Date(Date.now() + 3_600_000).toISOString();

    // 商品 A：主站 base_price = 100，多规格均含划线价，分站加价 20% 后零售价为 [120, 240]
    // 秒杀价 90（多规格折算为 [108, 216]），会员价 85（多规格折算为 [102, 204]，均高于底价 [85, 170]）
    const [flashMemberProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'subsite-flash-member-multi',
        title: '分站多规格秒杀会员商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 50,
        flashSalePrice: 90,
        flashSaleEndAt: futureEnd,
        flashSaleLimit: 20,
        memberPrice: 85,
        specsJson: JSON.stringify([
          { id: 'std', name: '标准版', price: 100, original_price: 150 },
          { id: 'pro', name: '专业版', price: 200, original_price: 300 },
        ]),
        isActive: 1,
      })
      .returning();

    // 商品 B：分站加价 20% 后零售价 [120, 240]，但平台 member_price = 50（远低于分站拿货底价 0.85 -> [85, 170]）
    const [clampedMemberProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'subsite-member-floor-clamp',
        title: '分站会员价底价保护商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 50,
        memberPrice: 50,
        specsJson: JSON.stringify([
          { id: 'std', name: '标准版', price: 100 },
          { id: 'pro', name: '专业版', price: 200 },
        ]),
        isActive: 1,
      })
      .returning();

    // 注册分站买家并充余额
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>(
      'http://beta.localhost/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          email: 'sub-buyer-pricing@example.test',
          password: 'SubBuyerPassword123!',
        }),
      }
    );
    expect(reg.status).toBe(200);
    await ctx.db.update(users).set({ balance: 2000 }).where(eq(users.id, reg.data.user.id));

    // 1. 验证商品 A 分站详情：pre_flash_price 精确保留秒杀前分站零售价 [120, 240]（而非划线价 [180, 360]）
    const detailA = await ctx.jsonRequest<{
      product: {
        price: number;
        pre_flash_price?: number;
        member_price: number | null;
        specs: Array<{
          id: string;
          price: number;
          original_price?: number;
          pre_flash_price?: number;
          member_price?: number | null;
        }>;
      };
    }>(`http://beta.localhost/api/storefront/products/${flashMemberProd.id}`);
    expect(detailA.status).toBe(200);
    expect(detailA.data.product.pre_flash_price).toBe(120);
    const specAPro = detailA.data.product.specs.find((s) => s.id === 'pro');
    expect(specAPro?.original_price).toBe(360);
    expect(specAPro?.pre_flash_price).toBe(240);
    expect(specAPro?.price).toBe(216);
    expect(specAPro?.member_price).toBe(204);

    // 真实下单商品 A 的 pro 规格：实收单价应严格等于展示会员价 204
    const orderA = await ctx.jsonRequest<{ order: { unit_price: number; total_amount: number } }>(
      'http://beta.localhost/api/orders',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          product_id: flashMemberProd.id,
          spec_id: 'pro',
          quantity: 1,
          contact_email: 'sub-buyer-pricing@example.test',
          payment_method: 'balance',
          idempotency_key: 'subsite-pricing-parity-a',
        }),
      }
    );
    expect(orderA.status).toBe(200);
    expect(orderA.data.order.unit_price).toBe(specAPro?.member_price);
    expect(orderA.data.order.total_amount).toBe(204);

    // 2. 验证商品 B 分站详情：member_price 被钳位到拿货底价（std: 85, pro: 170），与下单实收 100% 一致
    const detailB = await ctx.jsonRequest<{
      product: {
        member_price: number | null;
        specs: Array<{ id: string; price: number; member_price?: number | null }>;
      };
    }>(`http://beta.localhost/api/storefront/products/${clampedMemberProd.id}`);
    expect(detailB.status).toBe(200);
    expect(detailB.data.product.member_price).toBe(85);
    const specBPro = detailB.data.product.specs.find((s) => s.id === 'pro');
    expect(specBPro?.member_price).toBe(170);

    const orderB = await ctx.jsonRequest<{ order: { unit_price: number; total_amount: number } }>(
      'http://beta.localhost/api/orders',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          product_id: clampedMemberProd.id,
          spec_id: 'pro',
          quantity: 1,
          contact_email: 'sub-buyer-pricing@example.test',
          payment_method: 'balance',
          idempotency_key: 'subsite-pricing-parity-b',
        }),
      }
    );
    expect(orderB.status).toBe(200);
    expect(orderB.data.order.unit_price).toBe(specBPro?.member_price);
    expect(orderB.data.order.total_amount).toBe(170);
  });

  it('8. 分站平台商品多规格与无规格秒杀价受拿货底价钳位，列表/详情展示价与下单实收一致且零泄露底价', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [tier] = await ctx.db.select().from(agentTiers).limit(1);
    const [gammaOwner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'gamma@accthub.dev',
        displayName: 'Gamma',
        passwordHash: await hashPassword('Gamma123!'),
        role: 'agent',
      })
      .returning();
    await ctx.db.insert(agents).values({
      userId: gammaOwner.id,
      tierId: tier.id,
      slug: 'gamma',
      brandName: 'Gamma 严选',
      markupPercent: 50,
      apiKey: 'ah_agent_gamma_test_key',
      status: 'active',
    });

    const futureEnd = new Date(Date.now() + 3_600_000).toISOString();
    // 多规格秒杀价 40（pro 原价 200，分站加价50%零售 300，比例折算 120 < 拿货底价 170 -> 钳位 170）
    const [multiFlashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'probe-33-multi-flash',
        title: '多规格超低秒杀商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 50,
        flashSalePrice: 40,
        flashSaleEndAt: futureEnd,
        flashSaleLimit: 20,
        specsJson: JSON.stringify([
          { id: 'std', name: '标准版', price: 100 },
          { id: 'pro', name: '专业版', price: 200 },
        ]),
        isFeatured: 1,
        isActive: 1,
      })
      .returning();

    // 无规格秒杀价 50（base_price 100，分站加价50%零售 150，50 < 拿货底价 85 -> 钳位 85）
    const [noSpecFlashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'probe-35-nospec-flash',
        title: '无规格超低秒杀商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 50,
        flashSalePrice: 50,
        flashSaleEndAt: futureEnd,
        flashSaleLimit: 20,
        specsJson: JSON.stringify([]),
        isFeatured: 1,
        isActive: 1,
      })
      .returning();

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>(
      'http://gamma.localhost/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          email: 'gamma-flash-buyer@example.test',
          password: 'GammaBuyer123!',
        }),
      }
    );
    expect(reg.status).toBe(200);
    await ctx.db.update(users).set({ balance: 2000 }).where(eq(users.id, reg.data.user.id));

    // 校验：详情、列表与下单三者一致为 170，且保留 pre_flash_price=300
    const detailMulti = await ctx.jsonRequest<{
      product: {
        price: number;
        specs: Array<{ id: string; price: number; pre_flash_price?: number }>;
      };
    }>(`http://gamma.localhost/api/storefront/products/${multiFlashProd.id}`);
    expect(detailMulti.status).toBe(200);
    const proSpec = detailMulti.data.product.specs.find((s) => s.id === 'pro');
    expect(proSpec?.pre_flash_price).toBe(300);
    expect(proSpec?.price).toBe(170);
    expect(JSON.stringify(detailMulti.data)).not.toContain('sellerDiscount');

    const orderMulti = await ctx.jsonRequest<{ order: { unit_price: number; total_amount: number } }>(
      'http://gamma.localhost/api/orders',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          product_id: multiFlashProd.id,
          spec_id: 'pro',
          quantity: 1,
          contact_email: 'gamma-flash-buyer@example.test',
          payment_method: 'balance',
          idempotency_key: 'probe-33-multi-flash-order',
        }),
      }
    );
    expect(orderMulti.status).toBe(200);
    expect(orderMulti.data.order.unit_price).toBe(170);
    expect(orderMulti.data.order.total_amount).toBe(170);

    // 校验：无规格详情与下单一致为 85，且保留 pre_flash_price=150
    const detailNoSpec = await ctx.jsonRequest<{
      product: { price: number; pre_flash_price?: number; specs: unknown[] };
    }>(`http://gamma.localhost/api/storefront/products/${noSpecFlashProd.id}`);
    expect(detailNoSpec.status).toBe(200);
    expect(detailNoSpec.data.product.specs).toHaveLength(0);
    expect(detailNoSpec.data.product.pre_flash_price).toBe(150);
    expect(detailNoSpec.data.product.price).toBe(85);

    const listRes = await ctx.jsonRequest<{
      items: Array<{ id: number; price: number; pre_flash_price?: number }>;
    }>('http://gamma.localhost/api/storefront/products?category=all&nocache=1');
    expect(listRes.status).toBe(200);
    const listNoSpec = listRes.data.items.find((i) => i.id === noSpecFlashProd.id);
    expect(listNoSpec?.price).toBe(85);
    expect(listNoSpec?.pre_flash_price).toBe(150);

    const orderNoSpec = await ctx.jsonRequest<{ order: { unit_price: number; total_amount: number } }>(
      'http://gamma.localhost/api/orders',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          product_id: noSpecFlashProd.id,
          quantity: 1,
          contact_email: 'gamma-flash-buyer@example.test',
          payment_method: 'balance',
          idempotency_key: 'probe-35-nospec-flash-order',
        }),
      }
    );
    expect(orderNoSpec.status).toBe(200);
    expect(orderNoSpec.data.order.unit_price).toBe(85);
    expect(orderNoSpec.data.order.total_amount).toBe(85);
  });

  it('9. 分站优惠券预检与推广金只读试算受拿货毛利约束，展示与实收一致', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [tier] = await ctx.db.select().from(agentTiers).limit(1);
    const [deltaOwner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'delta@accthub.dev',
        displayName: 'Delta',
        passwordHash: await hashPassword('Delta123!'),
        role: 'agent',
      })
      .returning();
    const [deltaAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: deltaOwner.id,
        tierId: tier.id,
        slug: 'delta',
        brandName: 'Delta 优品',
        markupPercent: 50,
        apiKey: 'ah_agent_delta_test_key',
        status: 'active',
      })
      .returning();

    // 分站立减 30 优惠券
    await ctx.db.insert(coupons).values({
      ownerAgentId: deltaAgent.id,
      code: 'SUB30',
      name: '分站立减 30',
      discountType: 'fixed',
      discountValue: 30,
      minOrderAmount: 50,
      maxUses: 100,
      usedCount: 0,
      isActive: 1,
    });

    // 商品 1：单规格 member_price = 70 被钳位至拿货底价 85
    const [prodFloorMember] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'probe-34a-floor-member',
        title: '底价会员商品',
        basePrice: 100,
        memberPrice: 70,
        stockMode: 'manual',
        manualStock: 50,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    // 商品 2：多规格按比例折算（70/100=0.7）后 std 会员价为 150 * 0.7 = 105（底价 85，毛利 20）
    const [prodMargin20] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'probe-34b-margin-20',
        title: '毛利20会员商品',
        basePrice: 100,
        memberPrice: 70,
        stockMode: 'manual',
        manualStock: 50,
        specsJson: JSON.stringify([
          { id: 'std', name: '标准版', price: 100 },
          { id: 'pro', name: '专业版', price: 200 },
        ]),
        isActive: 1,
      })
      .returning();

    // 商品 3：零售 150（底价 85，毛利 65），配合必填自定义字段验证试算不误拦截
    const [prodPromoMargin65] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'probe-37-promo-margin-65',
        title: '推广金毛利上限商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 50,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        customFieldsJson: JSON.stringify([{ key: 'account', label: '充值账号', required: true }]),
        isActive: 1,
      })
      .returning();

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>(
      'http://delta.localhost/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          email: 'delta-buyer@example.test',
          password: 'DeltaBuyer123!',
        }),
      }
    );
    expect(reg.status).toBe(200);
    await ctx.db
      .update(users)
      .set({ balance: 2000, promoBalance: 100 })
      .where(eq(users.id, reg.data.user.id));

    // 1. 接近底价无法用券 -> /coupons/validate 返回 400，/checkout/preview 标明不可用，/orders 返回 400
    const val34a = await ctx.jsonRequest<{ error: string }>(
      'http://delta.localhost/api/storefront/coupons/validate',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          code: 'SUB30',
          subtotal: 85,
          product_id: prodFloorMember.id,
          spec_id: 'std',
          quantity: 1,
        }),
      }
    );
    expect(val34a.status).toBe(400);
    expect(val34a.data.error).toContain('拿货底价');

    const prev34a = await ctx.jsonRequest<{
      unit_price: number;
      coupon_discount: number;
      coupon_valid: boolean;
      coupon_error?: string;
      total_amount: number;
    }>('http://delta.localhost/api/storefront/checkout/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: prodFloorMember.id,
        spec_id: 'std',
        quantity: 1,
        coupon_code: 'SUB30',
      }),
    });
    expect(prev34a.status).toBe(200);
    expect(prev34a.data.unit_price).toBe(85);
    expect(prev34a.data.coupon_valid).toBe(false);
    expect(prev34a.data.coupon_discount).toBe(0);
    expect(prev34a.data.coupon_error).toContain('拿货底价');
    expect(prev34a.data.total_amount).toBe(85);

    const ord34a = await ctx.jsonRequest('http://delta.localhost/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: prodFloorMember.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'delta-buyer@example.test',
        payment_method: 'balance',
        coupon_code: 'SUB30',
        idempotency_key: 'probe-34a-order',
      }),
    });
    expect(ord34a.status).toBe(400);

    // 2. 毛利 20 叠加立减 30 券 -> 预检与试算均截断为 discount=20, total=85，与下单实收 85 一致
    const val34b = await ctx.jsonRequest<{ discount_amount: number; final_amount: number }>(
      'http://delta.localhost/api/storefront/coupons/validate',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          code: 'SUB30',
          subtotal: 105,
          product_id: prodMargin20.id,
          spec_id: 'std',
          quantity: 1,
        }),
      }
    );
    expect(val34b.status).toBe(200);
    expect(val34b.data.discount_amount).toBe(20);
    expect(val34b.data.final_amount).toBe(85);

    const prev34b = await ctx.jsonRequest<{
      unit_price: number;
      subtotal: number;
      coupon_discount: number;
      coupon_valid: boolean;
      promo_used_amount: number;
      total_amount: number;
    }>('http://delta.localhost/api/storefront/checkout/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: prodMargin20.id,
        spec_id: 'std',
        quantity: 1,
        coupon_code: 'SUB30',
        use_promo_balance: true,
      }),
    });
    expect(prev34b.status).toBe(200);
    expect(prev34b.data.unit_price).toBe(105);
    expect(prev34b.data.coupon_valid).toBe(true);
    expect(prev34b.data.coupon_discount).toBe(20);
    expect(prev34b.data.promo_used_amount).toBe(0);
    expect(prev34b.data.total_amount).toBe(85);

    const ord34b = await ctx.jsonRequest<{ order: { total_amount: number; discount_amount: number } }>(
      'http://delta.localhost/api/orders',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          product_id: prodMargin20.id,
          spec_id: 'std',
          quantity: 1,
          contact_email: 'delta-buyer@example.test',
          payment_method: 'balance',
          coupon_code: 'SUB30',
          idempotency_key: 'probe-34b-order',
        }),
      }
    );
    expect(ord34b.status).toBe(200);
    expect(ord34b.data.order.total_amount).toBe(85);

    // 3. 零售 150、底价 85、promo_balance=100 -> 试算 promo_used_amount=65, total_amount=85，与下单实收一致且零泄露底价
    const prev37 = await ctx.jsonRequest<{
      unit_price: number;
      subtotal: number;
      coupon_discount: number;
      coupon_valid: boolean;
      promo_used_amount: number;
      total_amount: number;
    }>('http://delta.localhost/api/storefront/checkout/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: prodPromoMargin65.id,
        spec_id: 'std',
        quantity: 1,
        use_promo_balance: true,
      }),
    });
    expect(prev37.status).toBe(200);
    expect(prev37.data.unit_price).toBe(150);
    expect(prev37.data.subtotal).toBe(150);
    expect(prev37.data.promo_used_amount).toBe(65);
    expect(prev37.data.total_amount).toBe(85);
    const prevRaw = JSON.stringify(prev37.data);
    expect(prevRaw).not.toContain('sellerDiscount');
    expect(prevRaw).not.toContain('sellerCostFloor');
    expect(prevRaw).not.toContain('floorTotal');

    const ord37 = await ctx.jsonRequest<{
      order: { promo_used_amount: number; total_amount: number };
    }>('http://delta.localhost/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: prodPromoMargin65.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'delta-buyer@example.test',
        payment_method: 'balance',
        use_promo_balance: true,
        custom_inputs: { account: 'delta_user_1' },
        idempotency_key: 'probe-37-order',
      }),
    });
    expect(ord37.status).toBe(200);
    expect(ord37.data.order.promo_used_amount).toBe(65);
    expect(ord37.data.order.total_amount).toBe(85);
  });

  it('10. 分站拼团 (start/join) + 推广金：/checkout/preview 与 POST /api/orders 一致返回 85 且零泄露底价', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [tier] = await ctx.db.select().from(agentTiers).limit(1);
    const [epsilonOwner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'epsilon@accthub.dev',
        displayName: 'Epsilon',
        passwordHash: await hashPassword('Epsilon123!'),
        role: 'agent',
      })
      .returning();
    const [epsilonAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: epsilonOwner.id,
        tierId: tier.id,
        slug: 'epsilon',
        brandName: 'Epsilon 拼团优选',
        markupPercent: 50,
        apiKey: 'ah_agent_epsilon_test_key',
        status: 'active',
      })
      .returning();

    const [gbProduct] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'subsite-group-buy-promo',
        title: '分站拼团推广金测试商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 30,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 100,
        groupBuyHours: 24,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    const [leaderUser] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: epsilonAgent.id,
        email: 'gb-leader@example.test',
        displayName: 'Leader',
        passwordHash: await hashPassword('Leader123!'),
        role: 'user',
      })
      .returning();
    await ctx.db.insert(groupBuySessions).values({
      code: 'GBSUB85',
      siteAgentId: epsilonAgent.id,
      productId: gbProduct.id,
      specId: 'std',
      leaderUserId: leaderUser.id,
      leaderName: 'Leader',
      requiredSize: 2,
      currentSize: 1,
      groupPrice: 100,
      status: 'open',
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>(
      'http://epsilon.localhost/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          email: 'epsilon-gb-buyer@example.test',
          password: 'EpsilonBuyer123!',
        }),
      }
    );
    expect(reg.status).toBe(200);
    await ctx.db
      .update(users)
      .set({ balance: 2000, promoBalance: 100 })
      .where(eq(users.id, reg.data.user.id));

    // 1. start 模式试算与下单一致：拼团价 100、拿货底价 85、站长毛利 15 -> 推广金最多抵 15，实付 85
    const prevStart = await ctx.jsonRequest<{
      unit_price: number;
      subtotal: number;
      promo_used_amount: number;
      total_amount: number;
    }>('http://epsilon.localhost/api/storefront/checkout/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: gbProduct.id,
        spec_id: 'std',
        quantity: 1,
        use_promo_balance: true,
        group_buy_mode: 'start',
      }),
    });
    expect(prevStart.status).toBe(200);
    expect(prevStart.data.unit_price).toBe(100);
    expect(prevStart.data.subtotal).toBe(100);
    expect(prevStart.data.promo_used_amount).toBe(15);
    expect(prevStart.data.total_amount).toBe(85);
    const rawStart = JSON.stringify(prevStart.data);
    expect(rawStart).not.toContain('sellerDiscount');
    expect(rawStart).not.toContain('sellerCostFloor');
    expect(rawStart).not.toContain('floorTotal');

    const ordStart = await ctx.jsonRequest<{
      order: { unit_price: number; promo_used_amount: number; total_amount: number };
    }>('http://epsilon.localhost/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: gbProduct.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'epsilon-gb-buyer@example.test',
        payment_method: 'balance',
        use_promo_balance: true,
        group_buy_mode: 'start',
        idempotency_key: 'gb-subsite-start-promo',
      }),
    });
    expect(ordStart.status).toBe(200);
    expect(ordStart.data.order.unit_price).toBe(100);
    expect(ordStart.data.order.promo_used_amount).toBe(15);
    expect(ordStart.data.order.total_amount).toBe(85);

    // 2. join 模式试算与下单一致：入团 GBSUB85 同样返回 85
    const prevJoin = await ctx.jsonRequest<{
      unit_price: number;
      promo_used_amount: number;
      total_amount: number;
    }>('http://epsilon.localhost/api/storefront/checkout/preview', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: gbProduct.id,
        spec_id: 'std',
        quantity: 1,
        use_promo_balance: true,
        group_buy_mode: 'join',
        group_buy_code: 'GBSUB85',
      }),
    });
    expect(prevJoin.status).toBe(200);
    expect(prevJoin.data.unit_price).toBe(100);
    expect(prevJoin.data.promo_used_amount).toBe(15);
    expect(prevJoin.data.total_amount).toBe(85);

    const ordJoin = await ctx.jsonRequest<{
      order: { unit_price: number; promo_used_amount: number; total_amount: number };
    }>('http://epsilon.localhost/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({
        product_id: gbProduct.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'epsilon-gb-buyer@example.test',
        payment_method: 'balance',
        use_promo_balance: true,
        group_buy_mode: 'join',
        group_buy_code: 'GBSUB85',
        idempotency_key: 'gb-subsite-join-promo',
      }),
    });
    expect(ordJoin.status).toBe(200);
    expect(ordJoin.data.order.unit_price).toBe(100);
    expect(ordJoin.data.order.promo_used_amount).toBe(15);
    expect(ordJoin.data.order.total_amount).toBe(85);
  });

  it('11. POST /api/storefront/coupons/validate 对齐 use_promo_balance 与拼团参数，同时保持旧契约向后兼容', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [tier] = await ctx.db.select().from(agentTiers).limit(1);
    const [zetaOwner] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'zeta@accthub.dev',
        displayName: 'Zeta',
        passwordHash: await hashPassword('Zeta123!'),
        role: 'agent',
      })
      .returning();
    const [zetaAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: zetaOwner.id,
        tierId: tier.id,
        slug: 'zeta',
        brandName: 'Zeta 优选',
        markupPercent: 50,
        apiKey: 'ah_agent_zeta_test_key',
        status: 'active',
      })
      .returning();

    await ctx.db.insert(coupons).values({
      ownerAgentId: zetaAgent.id,
      code: 'ZETA30',
      name: '立减 30',
      discountType: 'fixed',
      discountValue: 30,
      minOrderAmount: 50,
      maxUses: 100,
      usedCount: 0,
      isActive: 1,
    });

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'zeta-coupon-promo-prod',
        title: '优惠券推广金校验商品',
        basePrice: 100,
        stockMode: 'manual',
        manualStock: 30,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 100,
        groupBuyHours: 24,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>(
      'http://zeta.localhost/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          email: 'zeta-buyer@example.test',
          password: 'ZetaBuyer123!',
        }),
      }
    );
    expect(reg.status).toBe(200);
    await ctx.db.update(users).set({ promoBalance: 100 }).where(eq(users.id, reg.data.user.id));

    // 1. 普通模式未传 use_promo_balance：仅扣除优惠券 30 -> 150 - 30 = 120
    const noPromo = await ctx.jsonRequest<{ discount_amount: number; final_amount: number }>(
      'http://zeta.localhost/api/storefront/coupons/validate',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          code: 'ZETA30',
          subtotal: 150,
          product_id: prod.id,
          spec_id: 'std',
          quantity: 1,
        }),
      }
    );
    expect(noPromo.status).toBe(200);
    expect(noPromo.data.discount_amount).toBe(30);
    expect(noPromo.data.final_amount).toBe(120);

    // 2. 普通模式传 use_promo_balance: true：剩余毛利 120 - 85 = 35 全部抵扣 -> final_amount = 85
    const withPromo = await ctx.jsonRequest<{ discount_amount: number; final_amount: number }>(
      'http://zeta.localhost/api/storefront/coupons/validate',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          code: 'ZETA30',
          subtotal: 150,
          product_id: prod.id,
          spec_id: 'std',
          quantity: 1,
          use_promo_balance: true,
        }),
      }
    );
    expect(withPromo.status).toBe(200);
    expect(withPromo.data.discount_amount).toBe(30);
    expect(withPromo.data.final_amount).toBe(85);
    expect(JSON.stringify(withPromo.data)).not.toContain('sellerDiscount');
    expect(JSON.stringify(withPromo.data)).not.toContain('sellerCostFloor');

    // 3. 拼团模式下用券：拼团价 100，底价 85，券 ZETA30 截断为 15 -> final_amount = 85
    const groupCoupon = await ctx.jsonRequest<{ discount_amount: number; final_amount: number }>(
      'http://zeta.localhost/api/storefront/coupons/validate',
      {
        method: 'POST',
        headers: { Authorization: `Bearer ${reg.data.token}` },
        body: JSON.stringify({
          code: 'ZETA30',
          subtotal: 100,
          product_id: prod.id,
          spec_id: 'std',
          quantity: 1,
          use_promo_balance: true,
          group_buy_mode: 'start',
        }),
      }
    );
    expect(groupCoupon.status).toBe(200);
    expect(groupCoupon.data.discount_amount).toBe(15);
    expect(groupCoupon.data.final_amount).toBe(85);

    // 4. 向后兼容：仅传 { code, subtotal } 维持原行为
    const compat = await ctx.jsonRequest<{ discount_amount: number; final_amount: number }>(
      'http://zeta.localhost/api/storefront/coupons/validate',
      {
        method: 'POST',
        body: JSON.stringify({ code: 'ZETA30', subtotal: 100 }),
      }
    );
    expect(compat.status).toBe(200);
    expect(compat.data.discount_amount).toBe(30);
    expect(compat.data.final_amount).toBe(70);
  });
});
