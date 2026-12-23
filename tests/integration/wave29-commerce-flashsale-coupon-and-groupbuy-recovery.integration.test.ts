import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  coupons,
  groupBuyMembers,
  groupBuySessions,
  orderRefunds,
  orders,
  paymentIntents,
  productCards,
  products,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { runScheduledGroupBuyMaintenance } from '../../worker/domains/commerce/group-buy.fulfill.service';
import {
  balanceOrderFlashSaleKey,
  balanceOrderRiskGroupBuyKey,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { recoverExpiredBalanceOrders } from '../../worker/domains/orders/orders.balance-recovery.service';
import {
  balanceOrderCouponKey,
  balanceOrderRiskFlashSaleKey,
  completeImmediateOrderAbort,
  orderDebitKey,
} from '../../worker/domains/orders/orders.wallet.repo';
import { finishOrderRefund } from '../../worker/domains/refund/refund.repo';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 29：秒杀/限量券上游在途退款回补、拼团即时中断残留清理、成团成员对账与崩溃防双扣卡密（子域 #2）', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    vi.unstubAllGlobals();
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function seedProductAndUser(
    appCtx: TestAppContext,
    overrides?: {
      flashSaleSold?: number;
      flashSaleStock?: number;
      userBalance?: number;
    }
  ) {
    const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const [grp] = await appCtx.db
      .insert(categoryGroups)
      .values({ slug: `w29-grp-${suffix}`, name: 'Wave29 专区', sortOrder: 1 })
      .returning();
    const [cat] = await appCtx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: `w29-cat-${suffix}`, name: 'Wave29 分类', sortOrder: 1 })
      .returning();
    const [prod] = await appCtx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: `w29-prod-${suffix}`,
        title: 'Wave29 秒杀拼团商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        flashSalePrice: 60,
        flashSaleLimit: overrides?.flashSaleStock ?? 10,
        flashSaleSold: overrides?.flashSaleSold ?? 0,
        isActive: 1,
      })
      .returning();
    const [user] = await appCtx.db
      .insert(users)
      .values({
        email: `w29-user-${suffix}@example.com`,
        displayName: 'Wave29 User',
        passwordHash: 'hash',
        role: 'user',
        balance: overrides?.userBalance ?? 500,
        promoBalance: 0,
      })
      .returning();
    return { prod, user };
  }

  it('upstream_pending 未交付订单退款时原子回补异步与即时余额路径的秒杀名额与限量券用量并清除断点', async () => {
    ctx = createTestApp();
    const { prod, user } = await seedProductAndUser(ctx, { flashSaleSold: 5, flashSaleStock: 10 });

    const [asyncCoupon] = await ctx.db
      .insert(coupons)
      .values({
        code: 'W29ASYNC',
        name: 'W29 异步限量券',
        discountType: 'fixed',
        discountValue: 10,
        maxUses: 10,
        usedCount: 3,
        isActive: 1,
      })
      .returning();
    const [instantCoupon] = await ctx.db
      .insert(coupons)
      .values({
        code: 'W29INSTANT',
        name: 'W29 即时限量券',
        discountType: 'fixed',
        discountValue: 10,
        maxUses: 10,
        usedCount: 2,
        isActive: 1,
      })
      .returning();

    // 场景 A：异步支付单 upstream_pending（带 $.fulfill_flash_sale_claimed 与 $.fulfill_coupon_id 断点）
    const asyncOrderNo = 'ORD-W29-UP-ASYNC';
    const intentNo = 'PI-W29-UP-ASYNC';
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: asyncOrderNo,
      userId: user.id,
      provider: 'stripe',
      amountCny: 100,
      payAmount: 100,
      currency: 'CNY',
      status: 'paid',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      payloadJson: JSON.stringify({
        fulfill_flash_sale_claimed: 2,
        fulfill_coupon_id: asyncCoupon.id,
      }),
    });
    const [asyncOrder] = await ctx.db
      .insert(orders)
      .values({
        orderNo: asyncOrderNo,
        userId: user.id,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 2,
        unitPrice: 50,
        totalAmount: 100,
        status: 'upstream_pending',
        paymentMethod: 'stripe',
        paymentIntentNo: intentNo,
        contactEmail: user.email,
        fulfillmentSource: 'upstream',
      })
      .returning();
    const [asyncRefund] = await ctx.db
      .insert(orderRefunds)
      .values({
        orderNo: asyncOrderNo,
        operationId: 'op-w29-async',
        siteAgentId: 0,
        mode: 'manual',
        route: 'wallet',
        status: 'pending',
        provider: 'stripe',
        originalPayment: intentNo,
        currency: 'CNY',
        amount: 100,
        amountCny: 100,
      })
      .returning();

    await finishOrderRefund(ctx.env.DB, asyncOrder, asyncRefund);

    const afterAsyncProd = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    const afterAsyncCoupon = await ctx.db.select().from(coupons).where(eq(coupons.id, asyncCoupon.id)).get();
    const afterIntent = await ctx.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, intentNo))
      .get();
    expect(afterAsyncProd?.flashSaleSold).toBe(3);
    expect(afterAsyncCoupon?.usedCount).toBe(2);
    expect(JSON.parse(afterIntent?.payloadJson || '{}')).not.toHaveProperty('fulfill_flash_sale_claimed');
    expect(JSON.parse(afterIntent?.payloadJson || '{}')).not.toHaveProperty('fulfill_coupon_id');

    // 场景 B：即时余额订单 upstream_pending（带 balance-order-flash-sale 与 balance-order-coupon 断点）
    const instantOrderNo = 'ORD-W29-UP-INSTANT';
    const [instantOrder] = await ctx.db
      .insert(orders)
      .values({
        orderNo: instantOrderNo,
        userId: user.id,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 50,
        totalAmount: 50,
        status: 'upstream_pending',
        paymentMethod: 'balance',
        contactEmail: user.email,
        fulfillmentSource: 'upstream',
      })
      .returning();
    await ctx.db.insert(walletEvents).values([
      {
        eventKey: balanceOrderFlashSaleKey(instantOrderNo),
        attemptId: 'tok-fs',
        amount: 1,
      },
      {
        eventKey: balanceOrderCouponKey(instantOrderNo),
        attemptId: 'tok-cp',
        amount: instantCoupon.id,
      },
    ]);
    const [instantRefund] = await ctx.db
      .insert(orderRefunds)
      .values({
        orderNo: instantOrderNo,
        operationId: 'op-w29-instant',
        siteAgentId: 0,
        mode: 'automatic',
        route: 'wallet',
        status: 'pending',
        provider: 'balance',
        originalPayment: instantOrderNo,
        currency: 'CNY',
        amount: 50,
        amountCny: 50,
      })
      .returning();

    await finishOrderRefund(ctx.env.DB, instantOrder, instantRefund);

    const afterInstantProd = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    const afterInstantCoupon = await ctx.db
      .select()
      .from(coupons)
      .where(eq(coupons.id, instantCoupon.id))
      .get();
    const leftFs = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderFlashSaleKey(instantOrderNo)))
      .get();
    const leftCp = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderCouponKey(instantOrderNo)))
      .get();

    expect(afterInstantProd?.flashSaleSold).toBe(2);
    expect(afterInstantCoupon?.usedCount).toBe(1);
    expect(leftFs).toBeUndefined();
    expect(leftCp).toBeUndefined();
  });

  it('completeImmediateOrderAbort 同时清理秒杀与拼团风险占位 wallet_events，避免孤儿事件泄漏', async () => {
    ctx = createTestApp();
    const { prod, user } = await seedProductAndUser(ctx, { userBalance: 200 });
    const orderNo = 'ORD-W29-ABORT-GB';

    await ctx.db.insert(orders).values({
      orderNo,
      userId: user.id,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 80,
      totalAmount: 80,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: user.email,
      fulfillmentSource: 'local',
    });
    await ctx.db.insert(walletEvents).values([
      { eventKey: orderDebitKey(orderNo), attemptId: 'tok-debit', amount: -80 },
      { eventKey: walletEventKey('order-abort-request', orderNo), attemptId: 'tok-abort', amount: 0 },
      { eventKey: balanceOrderRiskFlashSaleKey(orderNo), attemptId: 'tok-rfs', amount: 1 },
      { eventKey: balanceOrderRiskGroupBuyKey(orderNo), attemptId: 'tok-rgb', amount: 1 },
    ]);

    const aborted = await completeImmediateOrderAbort(ctx.db, orderNo);
    expect(aborted).toBe(true);

    const [fsRisk, gbRisk, orderRow] = await Promise.all([
      ctx.db
        .select()
        .from(walletEvents)
        .where(eq(walletEvents.eventKey, balanceOrderRiskFlashSaleKey(orderNo)))
        .get(),
      ctx.db
        .select()
        .from(walletEvents)
        .where(eq(walletEvents.eventKey, balanceOrderRiskGroupBuyKey(orderNo)))
        .get(),
      ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).get(),
    ]);
    expect(fsRisk).toBeUndefined();
    expect(gbRisk).toBeUndefined();
    expect(orderRow?.status).toBe('refunded');
  });

  it('runScheduledGroupBuyMaintenance 对齐已成团场次中带外人工发卡/已退款成员的 group_buy_members.status', async () => {
    ctx = createTestApp();
    const { prod, user } = await seedProductAndUser(ctx);
    const [user2] = await ctx.db
      .insert(users)
      .values({
        email: `w29-user2-${Date.now()}@example.com`,
        displayName: 'Wave29 User2',
        passwordHash: 'hash',
        role: 'user',
        balance: 100,
        promoBalance: 0,
      })
      .returning();

    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: `GBW29${Date.now().toString().slice(-5)}`,
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: user.id,
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 60,
        status: 'completed',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
      .returning();

    await ctx.db.insert(orders).values([
      {
        orderNo: 'ORD-W29-GB-DELIV',
        userId: user.id,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 60,
        totalAmount: 60,
        status: 'delivered',
        paymentMethod: 'balance',
        contactEmail: user.email,
        fulfillmentSource: 'local',
        groupBuySessionId: session.id,
      },
      {
        orderNo: 'ORD-W29-GB-REFUND',
        userId: user2.id,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 60,
        totalAmount: 60,
        status: 'refunded',
        paymentMethod: 'balance',
        contactEmail: user2.email,
        fulfillmentSource: 'local',
        groupBuySessionId: session.id,
      },
    ]);
    await ctx.db.insert(groupBuyMembers).values([
      {
        sessionId: session.id,
        userId: user.id,
        orderNo: 'ORD-W29-GB-DELIV',
        email: user.email,
        paidAmount: 60,
        promoUsedAmount: 0,
        status: 'paid',
      },
      {
        sessionId: session.id,
        userId: user2.id,
        orderNo: 'ORD-W29-GB-REFUND',
        email: user2.email,
        paidAmount: 60,
        promoUsedAmount: 0,
        status: 'paid',
      },
    ]);

    const res = await runScheduledGroupBuyMaintenance(ctx.env);
    expect(res).toBeDefined();

    const members = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.sessionId, session.id))
      .all();
    const byOrder = new Map(members.map((m) => [m.orderNo, m.status]));
    expect(byOrder.get('ORD-W29-GB-DELIV')).toBe('fulfilled');
    expect(byOrder.get('ORD-W29-GB-REFUND')).toBe('refunded');
  });

  it('已成团 processing 余额订单崩溃前已认领 1 张本地卡密时，recoverExpiredBalanceOrders 严禁降级 grouping 双扣第 2 张卡密', async () => {
    ctx = createTestApp();
    const { prod, user } = await seedProductAndUser(ctx);

    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: `GBREC${Date.now().toString().slice(-5)}`,
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: user.id,
        requiredSize: 1,
        currentSize: 1,
        groupPrice: 60,
        status: 'completed',
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
      .returning();

    const orderNo = 'ORD-W29-CRASH-GB';
    await ctx.db.insert(orders).values({
      orderNo,
      userId: user.id,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: user.email,
      fulfillmentSource: 'local',
      groupBuySessionId: session.id,
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId: user.id,
      orderNo,
      email: user.email,
      paidAmount: 60,
      promoUsedAmount: 0,
      status: 'paid',
    });
    // 写入已超时(>10分钟)的余额扣款事件，使 recoverExpiredBalanceOrders 接管恢复
    await ctx.db.insert(walletEvents).values({
      eventKey: orderDebitKey(orderNo),
      attemptId: 'tok-expired-debit',
      amount: -60,
      createdAt: '2020-01-01 00:00:00',
    });

    // 模拟崩溃前已成功认领第 1 张卡密，同时库存中还有第 2 张可用卡密
    await ctx.db.insert(productCards).values([
      {
        productId: prod.id,
        specId: 'std',
        cardContent: 'W29-CLAIMED-CARD-001',
        status: 'sold',
        orderNo,
        ownerAgentId: 0,
      },
      {
        productId: prod.id,
        specId: 'std',
        cardContent: 'W29-SPARE-CARD-002',
        status: 'available',
        ownerAgentId: 0,
      },
    ]);

    const recovered = await recoverExpiredBalanceOrders(ctx.env);
    expect(recovered).toBe(1);

    const [finalOrder, finalMember, allCards] = await Promise.all([
      ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).get(),
      ctx.db.select().from(groupBuyMembers).where(eq(groupBuyMembers.orderNo, orderNo)).get(),
      ctx.db.select().from(productCards).where(eq(productCards.productId, prod.id)).all(),
    ]);

    expect(finalOrder?.status).toBe('delivered');
    expect(finalMember?.status).toBe('fulfilled');
    const soldCards = allCards.filter((c) => c.status === 'sold');
    const availableCards = allCards.filter((c) => c.status === 'available');
    expect(soldCards).toHaveLength(1);
    expect(soldCards[0]?.orderNo).toBe(orderNo);
    expect(availableCards).toHaveLength(1);

    const plainPayload = await readDeliveryPayload(ctx.env, orderNo, finalOrder?.deliveredPayload || '');
    expect(plainPayload).toBe('W29-CLAIMED-CARD-001');
  });
});
