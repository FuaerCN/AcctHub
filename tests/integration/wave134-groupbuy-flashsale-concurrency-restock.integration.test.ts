import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  groupBuyMembers,
  groupBuySessions,
  orders,
  productCards,
  products,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import {
  bundleOrderClaimsKey,
  initBundleOrderClaimsRepo,
  rollbackBundleOrderClaimsRepo,
} from '../../worker/domains/commerce/bundle-claims.repo';
import {
  fulfillCompletedGroupBuySession,
  runScheduledGroupBuyMaintenance,
} from '../../worker/domains/commerce/group-buy.fulfill.service';
import {
  balanceOrderFlashSaleKey,
  balanceOrderFlashSaleStartKey,
  claimImmediateOrderFlashSaleRepo,
  rollbackImmediateOrderFlashSaleRepo,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import {
  completeImmediateOrderAbort,
  postBalanceOrderDebit,
  requestImmediateOrderAbort,
} from '../../worker/domains/orders/orders.wallet.repo';
import { INVENTORY_CREDENTIAL_SCOPE, sealScopedVaultCredential } from '../../worker/infra/credential-storage';
import { resetEdgeCacheInFlightForTest } from '../../worker/infra/edge-cache';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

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

describe('Wave 134：拼团与秒杀高并发库存回补（终态套餐防误回滚、秒杀中止防双退与成团恢复销量守恒）', () => {
  let ctx: TestAppContext;
  let categoryId: number;
  let userId: number;

  beforeEach(async () => {
    ctx = createTestApp({ MAIN_HOSTNAMES: 'shop.example.com' });
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w134', name: 'W134 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w134', name: 'W134 分类', groupId: grp.id })
      .returning();
    categoryId = cat.id;

    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'buyer-w134@example.com',
        passwordHash: 'hash',
        displayName: 'W134 Buyer',
        role: 'member',
        balance: 500,
        promoBalance: 0,
      })
      .returning();
    userId = buyer.id;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    resetEdgeCacheInFlightForTest();
    resetRateLimitBucketsForTest();
    ctx.close();
  });

  it('[W134-1] 组合套餐回滚守卫：已交付/已支付/上游履约中终态订单严禁释放卡密与回退子品库存，processing 态精准回滚且幂等', async () => {
    const [bundleProd] = await ctx.db
      .insert(products)
      .values({
        slug: 'bundle-w134',
        title: 'W134 组合套餐',
        categoryId,
        basePrice: 88,
        stockMode: 'cards',
        deliveryType: 'auto',
        isActive: 1,
      })
      .returning();
    const [childManual] = await ctx.db
      .insert(products)
      .values({
        slug: 'child-manual-w134',
        title: 'W134 手动子品',
        categoryId,
        basePrice: 30,
        stockMode: 'manual',
        manualStock: 8,
        salesCount: 2,
        isActive: 1,
      })
      .returning();
    const [childSeat] = await ctx.db
      .insert(products)
      .values({
        slug: 'child-seat-w134',
        title: 'W134 车位子品',
        categoryId,
        basePrice: 30,
        stockMode: 'seats',
        seatTotal: 5,
        seatUsed: 2,
        salesCount: 2,
        isActive: 1,
      })
      .returning();

    const sealedCard = await sealScopedVaultCredential(
      ctx.env,
      INVENTORY_CREDENTIAL_SCOPE,
      'BUNDLE-CARD-SECRET-134'
    );
    const deliveredOrderNo = 'ORD-W134-DELIVERED';
    await ctx.db.insert(orders).values({
      orderNo: deliveredOrderNo,
      publicOrderNo: 'PUB-W134-DELIVERED',
      userId,
      productId: bundleProd.id,
      productTitle: bundleProd.title,
      specId: 'default',
      specName: '标准版',
      quantity: 1,
      unitPrice: 88,
      totalAmount: 88,
      contactEmail: 'buyer-w134@example.com',
      paymentMethod: 'balance',
      status: 'delivered',
    });
    const [deliveredCard] = await ctx.db
      .insert(productCards)
      .values({
        productId: bundleProd.id,
        specId: 'default',
        cardContent: sealedCard,
        status: 'sold',
        orderNo: deliveredOrderNo,
      })
      .returning();
    await initBundleOrderClaimsRepo(ctx.db, deliveredOrderNo, {
      v: 1,
      step: 2,
      done: true,
      seats: [[childSeat.id, 1]],
      manuals: [[childManual.id, 1]],
      sales: [],
    });

    // 对已交付终态订单发起迟到回滚：必须拒绝且零副作用
    const blocked = await rollbackBundleOrderClaimsRepo(ctx.db, deliveredOrderNo);
    expect(blocked).toBe(false);

    const cardAfterBlocked = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, deliveredCard.id))
      .get();
    expect(cardAfterBlocked?.status).toBe('sold');
    expect(cardAfterBlocked?.orderNo).toBe(deliveredOrderNo);

    const manualAfterBlocked = await ctx.db
      .select()
      .from(products)
      .where(eq(products.id, childManual.id))
      .get();
    const seatAfterBlocked = await ctx.db.select().from(products).where(eq(products.id, childSeat.id)).get();
    expect(manualAfterBlocked?.manualStock).toBe(8);
    expect(seatAfterBlocked?.seatUsed).toBe(2);

    // 切为 processing 态后回滚：精确释放卡密、回补手动库存与席位、删除快照；二次调用幂等返回 false
    await ctx.db.update(orders).set({ status: 'processing' }).where(eq(orders.orderNo, deliveredOrderNo));
    const rolled = await rollbackBundleOrderClaimsRepo(ctx.db, deliveredOrderNo);
    expect(rolled).toBe(true);

    const cardAfterRollback = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, deliveredCard.id))
      .get();
    expect(cardAfterRollback?.status).toBe('available');
    expect(cardAfterRollback?.orderNo).toBeNull();

    const manualAfterRollback = await ctx.db
      .select()
      .from(products)
      .where(eq(products.id, childManual.id))
      .get();
    const seatAfterRollback = await ctx.db.select().from(products).where(eq(products.id, childSeat.id)).get();
    expect(manualAfterRollback?.manualStock).toBe(9);
    expect(manualAfterRollback?.salesCount).toBe(1);
    expect(seatAfterRollback?.seatUsed).toBe(1);
    expect(seatAfterRollback?.salesCount).toBe(1);

    const snapLeft = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, bundleOrderClaimsKey(deliveredOrderNo)))
      .get();
    expect(snapLeft).toBeUndefined();

    const rolledAgain = await rollbackBundleOrderClaimsRepo(ctx.db, deliveredOrderNo);
    expect(rolledAgain).toBe(false);
  });

  it('[W134-2] 秒杀余额单并发中止防双退：抢占秒杀名额后即使外层已先释放名额，abortBalanceOrder 仍安全退回余额且绝不双扣 flash_sale_sold', async () => {
    const startAt = new Date(Date.now() - 60_000).toISOString();
    const endAt = new Date(Date.now() + 3_600_000).toISOString();
    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        slug: 'flash-w134',
        title: 'W134 限时秒杀商品',
        categoryId,
        basePrice: 99,
        flashSalePrice: 49,
        flashSaleStartAt: startAt,
        flashSaleEndAt: endAt,
        flashSaleLimit: 5,
        flashSaleSold: 2,
        stockMode: 'cards',
        deliveryType: 'auto',
        isActive: 1,
      })
      .returning();

    const orderNo = 'ORD-W134-FLASH-RACE';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W134-FLASH-RACE',
      userId,
      productId: flashProd.id,
      productTitle: flashProd.title,
      specId: 'default',
      specName: '标准版',
      quantity: 1,
      unitPrice: 49,
      totalAmount: 49,
      contactEmail: 'buyer-w134@example.com',
      paymentMethod: 'balance',
      status: 'processing',
    });

    const debited = await postBalanceOrderDebit(ctx.db, {
      orderNo,
      userId,
      amount: 49,
      note: 'W134 秒杀余额扣款',
    });
    expect(debited).toBe(true);

    const claimedFlash = await claimImmediateOrderFlashSaleRepo(ctx.db, orderNo, {
      productId: flashProd.id,
      quantity: 1,
      expectedFlashSaleStartAt: startAt,
      expectedFlashSaleEndAt: endAt,
    });
    expect(claimedFlash).toBe(true);
    expect(
      (await ctx.db.select().from(products).where(eq(products.id, flashProd.id)).get())?.flashSaleSold
    ).toBe(3);

    // 模拟外层先回滚一次秒杀名额（flash_sale_sold 3 -> 2 并删事件），再触发完整中止退款
    const preRolled = await rollbackImmediateOrderFlashSaleRepo(ctx.db, orderNo, flashProd.id);
    expect(preRolled).toBe(true);
    expect(
      (await ctx.db.select().from(products).where(eq(products.id, flashProd.id)).get())?.flashSaleSold
    ).toBe(2);

    const aborted = await requestImmediateOrderAbort(ctx.db, orderNo);
    expect(aborted).toBe(true);

    const prodAfterRace = await ctx.db.select().from(products).where(eq(products.id, flashProd.id)).get();
    expect(prodAfterRace?.flashSaleSold).toBe(2);

    const userAfterRace = await ctx.db.select().from(users).where(eq(users.id, userId)).get();
    expect(userAfterRace?.balance).toBe(500);
    const ordAfterRace = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).get();
    expect(ordAfterRace?.status).toBe('refunded');

    // 常规路径（外层未提前释放）：completeImmediateOrderAbort 单批精准回退 1 次并清理全部秒杀事件
    const orderNo2 = 'ORD-W134-FLASH-NORMAL';
    await ctx.db.insert(orders).values({
      orderNo: orderNo2,
      publicOrderNo: 'PUB-W134-FLASH-NORMAL',
      userId,
      productId: flashProd.id,
      productTitle: flashProd.title,
      specId: 'default',
      specName: '标准版',
      quantity: 2,
      unitPrice: 49,
      totalAmount: 98,
      contactEmail: 'buyer-w134@example.com',
      paymentMethod: 'balance',
      status: 'processing',
    });
    expect(
      await postBalanceOrderDebit(ctx.db, { orderNo: orderNo2, userId, amount: 98, note: 'W134 秒杀2' })
    ).toBe(true);
    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, orderNo2, {
        productId: flashProd.id,
        quantity: 2,
        expectedFlashSaleStartAt: startAt,
        expectedFlashSaleEndAt: endAt,
      })
    ).toBe(true);
    expect(
      (await ctx.db.select().from(products).where(eq(products.id, flashProd.id)).get())?.flashSaleSold
    ).toBe(4);

    expect(await requestImmediateOrderAbort(ctx.db, orderNo2)).toBe(true);
    expect(await completeImmediateOrderAbort(ctx.db, orderNo2)).toBe(false);
    expect(
      (await ctx.db.select().from(products).where(eq(products.id, flashProd.id)).get())?.flashSaleSold
    ).toBe(2);
    expect(
      await ctx.db
        .select()
        .from(walletEvents)
        .where(eq(walletEvents.eventKey, balanceOrderFlashSaleKey(orderNo2)))
        .get()
    ).toBeUndefined();
    expect(
      await ctx.db
        .select()
        .from(walletEvents)
        .where(eq(walletEvents.eventKey, balanceOrderFlashSaleStartKey(orderNo2)))
        .get()
    ).toBeUndefined();
  });

  it('[W134-3] 拼团崩溃恢复销量守恒与超时退团目录缓存刷新：processing 断点续跑补记 sales_count 且过期退团触发 catalog 失效', async () => {
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        slug: 'gb-w134',
        title: 'W134 拼团商品',
        categoryId,
        basePrice: 100,
        groupBuyEnabled: 1,
        groupBuyPrice: 50,
        groupBuySize: 2,
        groupBuyHours: 24,
        stockMode: 'cards',
        deliveryType: 'auto',
        salesCount: 0,
        isActive: 1,
      })
      .returning();

    const sealedCard = await sealScopedVaultCredential(
      ctx.env,
      INVENTORY_CREDENTIAL_SCOPE,
      'GB-RECOVER-CARD-134'
    );
    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW134REC',
        siteAgentId: 0,
        productId: gbProd.id,
        specId: 'default',
        leaderUserId: userId,
        leaderName: 'W134 Buyer',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 50,
        status: 'completed',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
        completedAt: new Date().toISOString(),
      })
      .returning();

    const recoverOrderNo = 'ORD-W134-GB-RECOVER';
    await ctx.db.insert(orders).values({
      orderNo: recoverOrderNo,
      publicOrderNo: 'PUB-W134-GB-RECOVER',
      userId,
      productId: gbProd.id,
      productTitle: gbProd.title,
      specId: 'default',
      specName: '拼团版',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      contactEmail: 'buyer-w134@example.com',
      paymentMethod: 'balance',
      status: 'processing',
      groupBuySessionId: session.id,
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId,
      orderNo: recoverOrderNo,
      email: 'buyer-w134@example.com',
      paidAmount: 50,
      promoUsedAmount: 0,
      status: 'paid',
    });
    // 模拟崩溃前已完成卡密认领，但尚未写入 balance-order-stock 销量增量
    await ctx.db.insert(productCards).values({
      productId: gbProd.id,
      specId: 'default',
      cardContent: sealedCard,
      status: 'sold',
      orderNo: recoverOrderNo,
    });

    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://shop.example.com', {
      allowProcessingRecovery: true,
    });

    const recoveredOrder = await ctx.db.select().from(orders).where(eq(orders.orderNo, recoverOrderNo)).get();
    expect(recoveredOrder?.status).toBe('delivered');
    const prodAfterRecover = await ctx.db.select().from(products).where(eq(products.id, gbProd.id)).get();
    expect(prodAfterRecover?.salesCount).toBe(1);

    // 二次重入幂等：salesCount 维持 1
    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://shop.example.com', {
      allowProcessingRecovery: true,
    });
    expect((await ctx.db.select().from(products).where(eq(products.id, gbProd.id)).get())?.salesCount).toBe(
      1
    );

    // 超时未成团自动退款后，目录边缘缓存必须失效避免返回过期拼团状态
    installMemoryEdgeCache();
    const resMiss = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(resMiss.status).toBe(200);
    expect(resMiss.headers.get('X-Edge-Cache')).toBe('MISS');
    const resHit = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(resHit.status).toBe(200);
    expect(resHit.headers.get('X-Edge-Cache')).toBe('HIT');

    const [expiredSession] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW134EXP',
        siteAgentId: 0,
        productId: gbProd.id,
        specId: 'default',
        leaderUserId: userId,
        leaderName: 'W134 Buyer',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 50,
        status: 'open',
        expiresAt: new Date(Date.now() - 60_000).toISOString(),
      })
      .returning();
    const expOrderNo = 'ORD-W134-GB-EXP';
    await ctx.db.insert(orders).values({
      orderNo: expOrderNo,
      publicOrderNo: 'PUB-W134-GB-EXP',
      userId,
      productId: gbProd.id,
      productTitle: gbProd.title,
      specId: 'default',
      specName: '拼团版',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      contactEmail: 'buyer-w134@example.com',
      paymentMethod: 'balance',
      status: 'grouping',
      groupBuySessionId: expiredSession.id,
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: expiredSession.id,
      userId,
      orderNo: expOrderNo,
      email: 'buyer-w134@example.com',
      paidAmount: 50,
      promoUsedAmount: 0,
      status: 'paid',
    });

    const maint = await runScheduledGroupBuyMaintenance(ctx.env);
    expect(maint.expiredSessions).toBe(1);
    expect(maint.refundedMembers).toBe(1);

    const resAfterExpiredRefund = await ctx.request('https://shop.example.com/api/storefront/products');
    expect(resAfterExpiredRefund.status).toBe(200);
    expect(resAfterExpiredRefund.headers.get('X-Edge-Cache')).toBe('MISS');
  });
});
