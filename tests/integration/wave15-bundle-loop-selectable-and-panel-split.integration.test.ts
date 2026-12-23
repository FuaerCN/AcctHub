import fs from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  categories,
  categoryGroups,
  orders,
  paymentIntents,
  productCards,
  products,
  upstreamOrders,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import {
  assertValidBundleItems,
  fulfillBundleCardsAtomically,
  resolveBundleStockAndTitles,
} from '../../worker/domains/commerce/bundle.service';
import {
  fulfillSelectedCardAtomically,
  validateSelectedCardForCheckout,
} from '../../worker/domains/commerce/card-selection.service';
import {
  findAvailableSelectableCardForFulfillRepo,
  listPublicSelectableCardsRepo,
  quarantineBundleUpstreamAttemptsRepo,
} from '../../worker/domains/commerce/commerce.repo';
import {
  countAvailableCardsForSpec,
  listCandidateAvailableCards,
} from '../../worker/domains/fulfillment/fulfillment.repo';
import { executeUnifiedFulfillment } from '../../worker/domains/fulfillment/fulfillment.service';
import { postBalanceOrderStock } from '../../worker/domains/orders/orders.balance-recovery.repo';
import { recoverExpiredBalanceOrders } from '../../worker/domains/orders/orders.balance-recovery.service';
import {
  balanceOrderActive,
  postBalanceOrderDebit,
  requestImmediateOrderAbort,
} from '../../worker/domains/orders/orders.wallet.repo';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 15：套餐捆绑混合回滚、循环卡密并发轮询、预选卡密软锁防囤号与重型管理面板拆包零 Zod 集成验证', () => {
  let ctx: TestAppContext;
  let catId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'wave15-grp', name: 'Wave15 分组', nameEn: 'Wave15 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({
        groupId: grp.id,
        slug: 'wave15-cat',
        name: 'Wave15 分类',
        nameEn: 'Wave15 Cat',
        sortOrder: 1,
      })
      .returning({ id: categories.id });
    catId = cat.id;
  });

  afterEach(() => {
    ctx.close();
  });

  async function seedProduct(overrides: Partial<typeof products.$inferInsert> = {}) {
    const slug = overrides.slug ?? `p-${Math.random().toString(36).slice(2, 10)}`;
    const [row] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: 0,
        slug,
        title: overrides.title ?? slug,
        titleEn: overrides.titleEn ?? slug,
        basePrice: overrides.basePrice ?? 10,
        stockMode: overrides.stockMode ?? 'cards',
        deliveryType: overrides.deliveryType ?? 'auto',
        specsJson: JSON.stringify([{ id: 'default', name: '标准版', price: overrides.basePrice ?? 10 }]),
        isActive: 1,
        ...overrides,
      })
      .returning();
    return row;
  }

  it('1. 套餐捆绑：拦截自引用、嵌套套餐与跨租户子品绑定，且混合子品部分履约失败时全量原子回滚本地卡密与席位', async () => {
    const childCards = await seedProduct({ title: '子品A-卡密', stockMode: 'cards' });
    const childSeats = await seedProduct({
      title: '子品B-拼车席位',
      stockMode: 'seats',
      seatTotal: 5,
      seatUsed: 1,
    });
    const childEmpty = await seedProduct({ title: '子品C-缺货卡密', stockMode: 'cards' });
    const foreignChild = await seedProduct({ title: '分站私有子品', ownerAgentId: 99, stockMode: 'cards' });
    const nestedBundle = await seedProduct({
      title: '已存在的套餐',
      bundleItemsJson: JSON.stringify([{ product_id: childCards.id, spec_id: 'default', quantity: 1 }]),
    });

    // 自引用、嵌套、跨租户均被拦截
    await expect(
      assertValidBundleItems(ctx.db, {
        ownerAgentId: 0,
        selfProductId: childCards.id,
        bundleItems: [{ product_id: childCards.id, spec_id: 'default', quantity: 1 }],
      })
    ).rejects.toThrow(/自身/);

    await expect(
      assertValidBundleItems(ctx.db, {
        ownerAgentId: 0,
        bundleItems: [{ product_id: nestedBundle.id, spec_id: 'default', quantity: 1 }],
      })
    ).rejects.toThrow(/嵌套/);

    await expect(
      assertValidBundleItems(ctx.db, {
        ownerAgentId: 0,
        bundleItems: [{ product_id: foreignChild.id, spec_id: 'default', quantity: 1 }],
      })
    ).rejects.toThrow(/跨租户/);

    // 给子品A插入 2 张卡密，子品B有 4 个空席，子品C无库存
    await ctx.db.insert(productCards).values([
      {
        productId: childCards.id,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: 'CARD-A-1',
        status: 'available',
      },
      {
        productId: childCards.id,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: 'CARD-A-2',
        status: 'available',
      },
    ]);

    const stockInfo = await resolveBundleStockAndTitles(
      ctx.db,
      [
        { product_id: childCards.id, spec_id: 'default', quantity: 1 },
        { product_id: childSeats.id, spec_id: 'default', quantity: 2 },
      ],
      0
    );
    expect(stockInfo.maxSets).toBe(2);

    // 触发部分履约失败（A 成功占卡、B 成功占 2 席、C 缺货失败）-> 须原子全量回滚 A 与 B
    const bundleProd = await seedProduct({ title: '混合套餐' });
    const res = await fulfillBundleCardsAtomically(ctx.env, ctx.db, {
      orderNo: 'ORD-BUNDLE-RB-1',
      bundleProductId: bundleProd.id,
      bundleOwnerAgentId: 0,
      bundleItems: [
        { product_id: childCards.id, spec_id: 'default', quantity: 1 },
        { product_id: childSeats.id, spec_id: 'default', quantity: 2 },
        { product_id: childEmpty.id, spec_id: 'default', quantity: 1 },
      ],
      quantity: 1,
      allowUpstreamFallback: false,
    });
    expect(res.ok).toBe(false);

    // 验证子品A卡密均退回 available，子品B seatUsed 回到 1、salesCount 回到 0
    const cardsAfter = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.productId, childCards.id));
    expect(cardsAfter.every((c) => c.status === 'available' && c.orderNo === null)).toBe(true);

    const [seatsAfter] = await ctx.db.select().from(products).where(eq(products.id, childSeats.id));
    expect(seatsAfter.seatUsed).toBe(1);
    expect(seatsAfter.salesCount).toBe(0);
  });

  it('2. 套餐回滚隔离的上游记录不阻断买家余额订单即时退单', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'bundle-buyer@test.com',
        passwordHash: await hashPassword('Pass1234!'),
        displayName: 'BundleBuyer',
        role: 'user',
        balance: 100,
      })
      .returning();
    const prod = await seedProduct({ title: '上游混合套餐', basePrice: 20 });
    const orderNo = 'ORD-BUNDLE-UP-RB';
    await ctx.db.insert(orders).values({
      orderNo,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '标准版',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      paymentMethod: 'balance',
      status: 'processing',
    });

    const debited = await postBalanceOrderDebit(ctx.db, {
      orderNo,
      userId: buyer.id,
      amount: 20,
      note: 'test debit',
    });
    expect(debited).toBe(true);

    // 模拟套餐子品 A 曾落库一条上游直采记录，随后子品 B 失败将其隔离为 bundle_rollback / orphan
    await ctx.db.insert(upstreamOrders).values({
      localOrderNo: orderNo,
      idempotencyOutTradeNo: 'UP-IDEM-BUNDLE-1',
      sourceId: 1,
      productId: prod.id,
      specId: 'default',
      quantity: 1,
      upstreamOrderNo: 'UP-12345',
      upstreamCost: 10,
      status: 'succeeded',
      purpose: 'order_fulfill',
    });
    await quarantineBundleUpstreamAttemptsRepo(ctx.db, orderNo, '子品B缺货触发全套回滚');

    const aborted = await requestImmediateOrderAbort(ctx.db, orderNo);
    expect(aborted).toBe(true);

    const [buyerAfter] = await ctx.db.select().from(users).where(eq(users.id, buyer.id));
    expect(buyerAfter.balance).toBe(100);
    const [ordAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ordAfter.status).toBe('refunded');
  });

  it('3. 循环卡密：多张循环卡并发按单调销量游标均匀轮询分发，崩溃恢复按断点游标确定性还原同一卡密', async () => {
    const loopProd = await seedProduct({ title: '循环共享车位', stockMode: 'cards', basePrice: 5 });
    await ctx.db.insert(productCards).values([
      {
        productId: loopProd.id,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: 'LOOP-SEAT-1',
        status: 'available',
        isLoop: 1,
      },
      {
        productId: loopProd.id,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: 'LOOP-SEAT-2',
        status: 'available',
        isLoop: 1,
      },
      {
        productId: loopProd.id,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: 'LOOP-SEAT-3',
        status: 'available',
        isLoop: 1,
      },
    ]);

    const seen: Record<string, number> = {};
    for (let i = 0; i < 6; i++) {
      const r = await executeUnifiedFulfillment(ctx.env, {
        orderNo: `ORD-LOOP-${i}`,
        channel: 'web',
        paymentMethod: 'balance',
        productId: loopProd.id,
        productOwnerAgentId: 0,
        productTitle: loopProd.title,
        spec: { id: 'default', name: '标准版', price: 5 },
        specsCount: 1,
        quantity: 1,
        stockMode: 'cards',
        deliveryType: 'auto',
        contactEmail: 'loop@test.com',
        totalAmount: 5,
        originUrl: 'https://example.com',
        availability: {
          localCardAvail: 999,
          hasHealthyUpstream: false,
          forceUpstreamOnly: false,
          available: true,
        },
      });
      expect(r.ok).toBe(true);
      const line = r.deliveredLines[0];
      seen[line] = (seen[line] ?? 0) + 1;
    }

    // 6 单均匀落到 3 张循环卡（2/2/2），不会全砸到 LOOP-SEAT-1
    expect(seen['LOOP-SEAT-1']).toBe(2);
    expect(seen['LOOP-SEAT-2']).toBe(2);
    expect(seen['LOOP-SEAT-3']).toBe(2);

    // 验证余额订单崩溃恢复使用单调销量断点游标（salesCount 当前为 6 -> 新单推进到 7 -> offset = (7-1)%3 = 0 -> LOOP-SEAT-1；再下一单推进到 8 -> offset = (8-1)%3 = 1 -> LOOP-SEAT-2）
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'loop-rec@test.com',
        passwordHash: await hashPassword('Pass1234!'),
        displayName: 'LoopRec',
        role: 'user',
        balance: 50,
      })
      .returning();

    // 先推进 1 单到 salesCount = 7，再让崩溃单推进到 salesCount = 8（对应 LOOP-SEAT-2）
    await ctx.db.update(products).set({ salesCount: 7 }).where(eq(products.id, loopProd.id));
    const crashOrderNo = 'ORD-LOOP-CRASH-8';
    await ctx.db.insert(orders).values({
      orderNo: crashOrderNo,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: loopProd.id,
      productTitle: loopProd.title,
      specId: 'default',
      specName: '标准版',
      quantity: 1,
      unitPrice: 5,
      totalAmount: 5,
      paymentMethod: 'balance',
      status: 'processing',
    });
    await postBalanceOrderDebit(ctx.db, { orderNo: crashOrderNo, userId: buyer.id, amount: 5, note: 'loop' });
    const guard = balanceOrderActive(ctx.db, crashOrderNo);
    const cursor = await postBalanceOrderStock(ctx.db, crashOrderNo, {
      productId: loopProd.id,
      quantity: 1,
      mode: 'cards',
      guard,
    });
    expect(cursor).toBe(8);

    // 模拟 15 分钟前超时挂起，触发后台恢复
    await ctx.db
      .update(walletEvents)
      .set({ createdAt: '2020-01-01 00:00:00' })
      .where(eq(walletEvents.eventKey, JSON.stringify(['balance-order-debit', crashOrderNo])));

    await recoverExpiredBalanceOrders(ctx.env);
    const [recoveredOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, crashOrderNo));
    expect(recoveredOrder.status).toBe('delivered');
    const payload = await readDeliveryPayload(ctx.env, crashOrderNo, recoveredOrder.deliveredPayload);
    expect(payload).toContain('LOOP-SEAT-2');
  });

  it('4. 预选卡密：在途未过期支付单软锁防抢号/防盲盒截胡、过期自动释放、防单人囤号上限与履约二次校验', async () => {
    const selProd = await seedProduct({
      title: '靓号预选商品',
      allowCardSelection: 1,
      cardSelectFee: 5,
    });
    const inserted = await ctx.db
      .insert(productCards)
      .values([
        {
          productId: selProd.id,
          ownerAgentId: 0,
          specId: 'default',
          cardContent: 'VANITY-888',
          publicLabel: 'VIP-888',
          selectFee: 10,
          status: 'available',
        },
        {
          productId: selProd.id,
          ownerAgentId: 0,
          specId: 'default',
          cardContent: 'VANITY-999',
          publicLabel: 'VIP-999',
          selectFee: 10,
          status: 'available',
        },
        {
          productId: selProd.id,
          ownerAgentId: 0,
          specId: 'default',
          cardContent: 'NORMAL-001',
          publicLabel: '',
          selectFee: 0,
          status: 'available',
        },
        {
          productId: selProd.id,
          ownerAgentId: 0,
          specId: 'default',
          cardContent: 'VANITY-666',
          publicLabel: 'VIP-666',
          selectFee: 10,
          status: 'available',
        },
        {
          productId: selProd.id,
          ownerAgentId: 0,
          specId: 'default',
          cardContent: 'VANITY-777',
          publicLabel: 'VIP-777',
          selectFee: 10,
          status: 'available',
        },
      ])
      .returning();
    const [c888, c999, cNormal, c666, c777] = inserted;

    // 创建一笔未过期的 pending_payment 订单锁定 c888
    const futureIso = new Date(Date.now() + 20 * 60_000).toISOString().replace('T', ' ').slice(0, 19);
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-LOCK-1',
      contactEmail: 'hoarder@test.com',
      buyerIp: '203.0.113.10',
      productId: selProd.id,
      productTitle: selProd.title,
      specId: 'default',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      paymentMethod: 'epay',
      status: 'pending_payment',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PI-LOCK-1',
      bizType: 'order',
      bizRef: 'ORD-LOCK-1',
      provider: 'epay',
      amountCny: 20,
      payAmount: 20,
      status: 'pending',
      payloadJson: JSON.stringify({ fulfillment: { selectedCardId: c888.id } }),
      expiresAt: futureIso,
    });

    // 前台列表自动隐藏被软锁的 c888，可用库存从 5 变为 4
    const pubList = await listPublicSelectableCardsRepo(ctx.db, selProd.id, 0, 'default');
    expect(pubList.some((c) => c.id === c888.id)).toBe(false);
    expect(pubList.some((c) => c.id === c999.id)).toBe(true);
    expect(await countAvailableCardsForSpec(ctx.db, selProd.id, 'default', 0)).toBe(4);

    // 另一买家下单选中 c888 被 409 拒绝
    await expect(
      validateSelectedCardForCheckout(ctx.db, {
        product: selProd,
        specId: 'default',
        qty: 1,
        selectedCardId: c888.id,
        email: 'other@test.com',
        buyerIp: '198.51.100.2',
      })
    ).rejects.toThrow(/锁定支付中/);

    // 盲盒买家优先拿无标签免费卡 cNormal，且不会看到被软锁的 c888
    const blindCandidates = await listCandidateAvailableCards(ctx.db, selProd.id, 'default', 10, 0);
    expect(blindCandidates[0].id).toBe(cNormal.id);
    expect(blindCandidates.some((c) => c.id === c888.id)).toBe(false);

    // 同一买家再锁 2 笔（累计 3 笔）后，第 4 笔被防囤号拦截
    for (const [idx, card] of [
      [2, c999],
      [3, c666],
    ] as const) {
      await ctx.db.insert(orders).values({
        orderNo: `ORD-LOCK-${idx}`,
        contactEmail: 'hoarder@test.com',
        buyerIp: '203.0.113.10',
        productId: selProd.id,
        productTitle: selProd.title,
        specId: 'default',
        quantity: 1,
        unitPrice: 20,
        totalAmount: 20,
        paymentMethod: 'epay',
        status: 'pending_payment',
      });
      await ctx.db.insert(paymentIntents).values({
        intentNo: `PI-LOCK-${idx}`,
        bizType: 'order',
        bizRef: `ORD-LOCK-${idx}`,
        provider: 'epay',
        amountCny: 20,
        payAmount: 20,
        status: 'pending',
        payloadJson: JSON.stringify({ fulfillment: { selectedCardId: card.id } }),
        expiresAt: futureIso,
      });
    }
    await expect(
      validateSelectedCardForCheckout(ctx.db, {
        product: selProd,
        specId: 'default',
        qty: 1,
        selectedCardId: c777.id,
        email: 'hoarder@test.com',
        buyerIp: '203.0.113.10',
      })
    ).rejects.toThrow(/未支付的预选卡密订单/);

    // 支付意图过期后 c888 立即自动释放恢复可选
    await ctx.db
      .update(paymentIntents)
      .set({ expiresAt: '2020-01-01 00:00:00' })
      .where(eq(paymentIntents.intentNo, 'PI-LOCK-1'));
    const pubAfterExpire = await listPublicSelectableCardsRepo(ctx.db, selProd.id, 0, 'default');
    expect(pubAfterExpire.some((c) => c.id === c888.id)).toBe(true);

    // 下单前置校验：无公开标签卡密与关闭预选开关的商品均不可走预选下单，已售出卡密履约二次校验须拦截
    await expect(
      validateSelectedCardForCheckout(ctx.db, {
        product: selProd,
        specId: 'default',
        qty: 1,
        selectedCardId: cNormal.id,
      })
    ).rejects.toThrow(/失效|重新挑选/);

    await expect(
      validateSelectedCardForCheckout(ctx.db, {
        product: { ...selProd, allowCardSelection: 0 },
        specId: 'default',
        qty: 1,
        selectedCardId: c888.id,
      })
    ).rejects.toThrow(/未开启卡密预选/);

    const okFulfill = await fulfillSelectedCardAtomically(ctx.env, ctx.db, {
      orderNo: 'ORD-SEL-WIN',
      productId: selProd.id,
      productOwnerAgentId: 0,
      specId: 'default',
      selectedCardId: c888.id,
    });
    expect(okFulfill.ok).toBe(true);
    expect(
      await findAvailableSelectableCardForFulfillRepo(ctx.db, {
        cardId: c888.id,
        productId: selProd.id,
        productOwnerAgentId: 0,
        specId: 'default',
      })
    ).toBeNull();
  });

  it('5. 前端 Wave 15 重型管理面板按需拆包与全客户端零 vendor-zod 体积预算守卫', () => {
    const assetsDir = path.resolve(process.cwd(), 'dist/client/assets');
    if (!fs.existsSync(assetsDir)) return;
    const files = fs.readdirSync(assetsDir);

    // 全客户端产物不包含 vendor-zod（剥离 Rollup 末尾 8 位内容哈希后再检测块名，避免随机哈希误判）
    const zodChunks = files.filter((f) => /zod/i.test(f.replace(/-[A-Za-z0-9_-]{8}\.(js|css)$/, '')));
    expect(zodChunks).toEqual([]);

    // 目标面板体积预算断言
    const checkBudget = (prefix: string, maxKb: number) => {
      const hit = files.find((f) => f.startsWith(`${prefix}-`) && f.endsWith('.js'));
      expect(hit, `missing chunk ${prefix}`).toBeTruthy();
      if (!hit) return;
      const sizeKb = fs.statSync(path.join(assetsDir, hit)).size / 1024;
      expect(sizeKb, `${hit} = ${sizeKb.toFixed(2)} kB exceeds ${maxKb} kB`).toBeLessThan(maxKb);
    };

    checkBudget('AdminNoticeCenter', 25);
    checkBudget('AdminAgentsTab', 16);
    checkBudget('AdminAiPanel', 18);
    checkBudget('AdminSettingsTab', 15);
    checkBudget('AgentBrandDomainTab', 18);
    checkBudget('AgentPricingPanel', 36);
  });
});
