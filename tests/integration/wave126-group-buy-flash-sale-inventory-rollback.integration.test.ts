import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  coupons,
  groupBuyMembers,
  groupBuySessions,
  orders,
  paymentIntents,
  products,
  promoTransactions,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import {
  createGroupBuySessionRepo,
  deleteEmptyGroupBuySessionRepo,
  joinGroupBuySessionAtomicRepo,
} from '../../worker/domains/commerce/group-buy.repo';
import { commitPaidGroupBuyOrder } from '../../worker/domains/commerce/group-buy.service';
import {
  balanceOrderFlashSaleKey,
  claimDirectOrderCoupon,
  claimImmediateOrderFlashSaleRepo,
  directOrderCouponKey,
  rollbackDirectOrderCoupon,
  rollbackImmediateOrderFlashSaleRepo,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import {
  claimFlashSaleWithCheckpointRepo,
  rollbackFlashSaleWithCheckpointRepo,
  rollbackPaidOrderStockWithCheckpointRepo,
} from '../../worker/domains/payment/payment.fulfill.repo';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 126：拼团与秒杀高并发库存回补（0人幽灵团防劫持、异步租约失效防伪造回滚、已交付订单防误回补）', () => {
  let ctx: TestAppContext;
  let catId: number;
  const flashStart = '2026-01-01 00:00:00';
  const flashEnd = '2099-12-31 23:59:59';

  beforeEach(async () => {
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w126', name: 'W126 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w126', name: 'W126 分类', groupId: grp.id })
      .returning();
    catId = cat.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 0 人幽灵拼团在参团原子层与业务层均被拦截并自动全额退款，原空团仍可安全清理', async () => {
    const [leader] = await ctx.db
      .insert(users)
      .values({
        email: 'leader-w126@example.com',
        passwordHash: 'hash',
        displayName: '团长',
        balance: 0,
      })
      .returning();
    const [joiner] = await ctx.db
      .insert(users)
      .values({
        email: 'joiner-w126@example.com',
        passwordHash: 'hash',
        displayName: '参团者',
        balance: 0,
        promoBalance: 0,
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w126-ghost-gb',
        title: 'W126 拼团商品',
        categoryId: catId,
        basePrice: 50,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 30,
        groupBuyHours: 24,
      })
      .returning();

    const ghostSession = await createGroupBuySessionRepo(ctx.db, {
      code: 'GB-W126-GHOST',
      siteAgentId: 0,
      productId: prod.id,
      specId: 'default',
      leaderUserId: leader.id,
      leaderName: '团长',
      requiredSize: 2,
      currentSize: 0,
      groupPrice: 30,
      status: 'open',
      expiresAt: '2099-12-31 23:59:59',
    });
    expect(ghostSession).not.toBeNull();
    if (!ghostSession) return;

    await ctx.db.insert(orders).values({
      orderNo: 'ORD-W126-JOIN-01',
      publicOrderNo: 'PUB-W126-JOIN-01',
      userId: joiner.id,
      contactEmail: joiner.email,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      quantity: 1,
      unitPrice: 30,
      totalAmount: 25,
      promoUsedAmount: 5,
      status: 'processing',
      paymentMethod: 'balance',
    });
    await ctx.db.insert(promoTransactions).values({
      userId: joiner.id,
      amount: -5,
      balanceAfter: 0,
      type: 'spend',
      refNo: 'ORD-W126-JOIN-01',
      note: '测试拼团推广金抵扣',
    });

    // 1a. Repository 层 requireNonEmpty: true 必须原子拒绝 0 人幽灵团
    const atomicRejected = await joinGroupBuySessionAtomicRepo(ctx.db, {
      sessionId: ghostSession.id,
      userId: joiner.id,
      orderNo: 'ORD-W126-JOIN-01',
      email: joiner.email,
      paidAmount: 25,
      promoUsedAmount: 5,
      nowIso: new Date().toISOString(),
      requireNonEmpty: true,
    });
    expect(atomicRejected.joined).toBe(false);

    // 1b. Service 层 mode === 'join' 必须拦截并触发冲突全额退款（实付 + 推广金）
    const serviceRes = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: prod,
      specId: 'default',
      orderNo: 'ORD-W126-JOIN-01',
      user: { id: joiner.id, displayName: joiner.displayName, email: joiner.email },
      contactEmail: joiner.email,
      paidAmount: 25,
      promoUsedAmount: 5,
      mode: 'join',
      groupBuyCode: ghostSession.code,
      originUrl: 'https://example.com',
    });
    expect(serviceRes.refundedOnJoinConflict).toBe(true);

    const [updatedJoiner, updatedOrder, members, sessionRow] = await Promise.all([
      ctx.db.select().from(users).where(eq(users.id, joiner.id)).get(),
      ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-W126-JOIN-01')).get(),
      ctx.db.select().from(groupBuyMembers).where(eq(groupBuyMembers.sessionId, ghostSession.id)),
      ctx.db.select().from(groupBuySessions).where(eq(groupBuySessions.id, ghostSession.id)).get(),
    ]);
    expect(updatedJoiner?.balance).toBe(25);
    expect(updatedJoiner?.promoBalance).toBe(5);
    expect(updatedOrder?.status).toBe('refunded');
    expect(members).toHaveLength(0);
    expect(sessionRow?.currentSize).toBe(0);

    // 1c. 空团未被污染，可被 deleteEmptyGroupBuySessionRepo 干净清理
    await deleteEmptyGroupBuySessionRepo(ctx.db, ghostSession.id);
    const afterCleanup = await ctx.db
      .select()
      .from(groupBuySessions)
      .where(eq(groupBuySessions.id, ghostSession.id))
      .get();
    expect(afterCleanup).toBeUndefined();
  });

  it('2. 异步秒杀占位与回滚在履约租约失效后严格返回 false，绝不伪造成功或越权清除断点', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w126-async-flash',
        title: 'W126 异步秒杀商品',
        categoryId: catId,
        basePrice: 100,
        flashSalePrice: 49,
        flashSaleLimit: 5,
        flashSaleSold: 0,
        flashSaleStartAt: flashStart,
        flashSaleEndAt: flashEnd,
      })
      .returning();

    const intentNo = 'PI-W126-FLASH-01';
    const activeLease = { intentNo, token: 'lease-active-w126' };
    const staleLease = { intentNo, token: 'lease-stale-w126' };

    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizRef: 'ORD-W126-FLASH-01',
      provider: 'epay',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: activeLease.token,
      fulfillLeaseUntil: '2099-12-31 23:59:59',
      amountCny: 98,
      payAmount: 98,
      expiresAt: '2099-12-31 23:59:59',
      payloadJson: JSON.stringify({}),
    });

    // 持有活跃租约抢占 2 个秒杀名额
    const claimed = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      qty: 2,
      lease: activeLease,
      expectedFlashSaleStartAt: flashStart,
      expectedFlashSaleEndAt: flashEnd,
    });
    expect(claimed).toBe(true);

    // 失租旧 Worker 重入 claim 必须返回 false（不能因断点已存在就放行）
    const staleReclaim = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      qty: 2,
      lease: staleLease,
      expectedFlashSaleStartAt: flashStart,
      expectedFlashSaleEndAt: flashEnd,
    });
    expect(staleReclaim).toBe(false);

    // 失租旧 Worker 尝试回滚必须返回 false，且秒杀计数与断点保持不变
    const staleRollback = await rollbackFlashSaleWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      lease: staleLease,
    });
    expect(staleRollback).toBe(false);
    const prodAfterStale = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    expect(prodAfterStale?.flashSaleSold).toBe(2);

    // 持有活跃租约回滚必须返回 true，精准回补 flashSaleSold 并幂等清除断点
    const activeRollback = await rollbackFlashSaleWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      lease: activeLease,
    });
    expect(activeRollback).toBe(true);
    const prodAfterRollback = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    expect(prodAfterRollback?.flashSaleSold).toBe(0);

    // 重复回滚幂等返回 false
    const secondRollback = await rollbackFlashSaleWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      lease: activeLease,
    });
    expect(secondRollback).toBe(false);
  });

  it('3. 异步本地库存断点回补在租约失效后返回 false，持有活跃租约时原子回补并清断点', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w126-async-stock',
        title: 'W126 异步人工库存商品',
        categoryId: catId,
        basePrice: 20,
        stockMode: 'manual_stock',
        deliveryType: 'manual',
        manualStock: 7,
        salesCount: 3,
      })
      .returning();

    const intentNo = 'PI-W126-STOCK-01';
    const activeLease = { intentNo, token: 'lease-stock-active' };
    const staleLease = { intentNo, token: 'lease-stock-stale' };

    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizRef: 'ORD-W126-STOCK-01',
      provider: 'epay',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: activeLease.token,
      fulfillLeaseUntil: '2099-12-31 23:59:59',
      amountCny: 60,
      payAmount: 60,
      expiresAt: '2099-12-31 23:59:59',
      payloadJson: JSON.stringify({
        fulfill_local_stock: 1,
      }),
    });

    const staleRes = await rollbackPaidOrderStockWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      qty: 3,
      lease: staleLease,
    });
    expect(staleRes).toBe(false);
    const afterStale = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    expect(afterStale?.manualStock).toBe(7);
    expect(afterStale?.salesCount).toBe(3);

    const activeRes = await rollbackPaidOrderStockWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      qty: 3,
      lease: activeLease,
    });
    expect(activeRes).toBe(true);
    const afterActive = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    expect(afterActive?.manualStock).toBe(10);
    expect(afterActive?.salesCount).toBe(0);

    const repeatRes = await rollbackPaidOrderStockWithCheckpointRepo(ctx.db, {
      productId: prod.id,
      qty: 3,
      lease: activeLease,
    });
    expect(repeatRes).toBe(false);
  });

  it('4. 即时秒杀与直扣优惠券回滚严禁穿透已交付订单，未交付中止订单则精准原子回补', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w126-instant-guard',
        title: 'W126 即时秒杀商品',
        categoryId: catId,
        basePrice: 80,
        flashSalePrice: 40,
        flashSaleLimit: 5,
        flashSaleSold: 0,
        flashSaleStartAt: flashStart,
        flashSaleEndAt: flashEnd,
      })
      .returning();
    const [coupon] = await ctx.db
      .insert(coupons)
      .values({
        code: 'W126COUPON',
        name: 'W126 满减券',
        discountType: 'fixed',
        discountValue: 5,
        maxUses: 5,
        usedCount: 0,
        isActive: 1,
        ownerAgentId: 0,
      })
      .returning();

    const deliveredOrderNo = 'ORD-W126-DELIVERED';
    const abortedOrderNo = 'ORD-W126-ABORTED';
    await ctx.db.insert(orders).values([
      {
        orderNo: deliveredOrderNo,
        publicOrderNo: 'PUB-W126-DELIVERED',
        contactEmail: 'ok@example.com',
        productId: prod.id,
        productTitle: prod.title,
        quantity: 2,
        unitPrice: 40,
        totalAmount: 75,
        status: 'processing',
        paymentMethod: 'demo_instant',
      },
      {
        orderNo: abortedOrderNo,
        publicOrderNo: 'PUB-W126-ABORTED',
        contactEmail: 'abort@example.com',
        productId: prod.id,
        productTitle: prod.title,
        quantity: 1,
        unitPrice: 40,
        totalAmount: 35,
        status: 'processing',
        paymentMethod: 'demo_instant',
      },
    ]);

    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, deliveredOrderNo, {
        productId: prod.id,
        quantity: 2,
        expectedFlashSaleStartAt: flashStart,
        expectedFlashSaleEndAt: flashEnd,
      })
    ).toBe(true);
    expect(await claimDirectOrderCoupon(ctx.db, deliveredOrderNo, coupon.id)).toBe(true);

    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, abortedOrderNo, {
        productId: prod.id,
        quantity: 1,
        expectedFlashSaleStartAt: flashStart,
        expectedFlashSaleEndAt: flashEnd,
      })
    ).toBe(true);
    expect(await claimDirectOrderCoupon(ctx.db, abortedOrderNo, coupon.id)).toBe(true);

    // 模拟并发终态落库为 delivered
    await ctx.db.update(orders).set({ status: 'delivered' }).where(eq(orders.orderNo, deliveredOrderNo));

    // 对已交付订单误触发回滚必须全部拦截
    expect(await rollbackImmediateOrderFlashSaleRepo(ctx.db, deliveredOrderNo, prod.id)).toBe(false);
    expect(await rollbackDirectOrderCoupon(ctx.db, deliveredOrderNo)).toBe(false);

    const [prodAfterDeliveredGuard, couponAfterDeliveredGuard, keptFlashEvt, keptCouponEvt] =
      await Promise.all([
        ctx.db.select().from(products).where(eq(products.id, prod.id)).get(),
        ctx.db.select().from(coupons).where(eq(coupons.id, coupon.id)).get(),
        ctx.db
          .select()
          .from(walletEvents)
          .where(eq(walletEvents.eventKey, balanceOrderFlashSaleKey(deliveredOrderNo)))
          .get(),
        ctx.db
          .select()
          .from(walletEvents)
          .where(eq(walletEvents.eventKey, directOrderCouponKey(deliveredOrderNo)))
          .get(),
      ]);
    expect(prodAfterDeliveredGuard?.flashSaleSold).toBe(3);
    expect(couponAfterDeliveredGuard?.usedCount).toBe(2);
    expect(keptFlashEvt).toBeDefined();
    expect(keptCouponEvt).toBeDefined();

    // 对仍处于 processing 的中止订单回滚则精准回补并清事件，重试幂等
    expect(await rollbackImmediateOrderFlashSaleRepo(ctx.db, abortedOrderNo, prod.id)).toBe(true);
    expect(await rollbackDirectOrderCoupon(ctx.db, abortedOrderNo)).toBe(true);
    expect(await rollbackImmediateOrderFlashSaleRepo(ctx.db, abortedOrderNo, prod.id)).toBe(false);
    expect(await rollbackDirectOrderCoupon(ctx.db, abortedOrderNo)).toBe(false);

    const [prodFinal, couponFinal] = await Promise.all([
      ctx.db.select().from(products).where(eq(products.id, prod.id)).get(),
      ctx.db.select().from(coupons).where(eq(coupons.id, coupon.id)).get(),
    ]);
    expect(prodFinal?.flashSaleSold).toBe(2);
    expect(couponFinal?.usedCount).toBe(1);
  });
});
