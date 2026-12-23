import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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
import { completeAdminOrderFulfillRepo } from '../../worker/domains/admin/admin.orders-cards.repo';
import { approveRiskOrder } from '../../worker/domains/admin/admin.orders-cards.service';
import { commitPaidGroupBuyOrder } from '../../worker/domains/commerce/group-buy.service';
import {
  balanceOrderFlashSaleKey,
  balanceOrderFlashSaleStartKey,
  balanceOrderRiskFlashSaleKey,
  balanceOrderRiskGroupBuyKey,
  balanceOrderRiskSelectedCardKey,
  buildMarkImmediateRiskFlashSaleStatement,
  buildMarkImmediateRiskGroupBuyStatement,
  buildMarkImmediateRiskSelectedCardStatement,
  claimDirectOrderCoupon,
  claimImmediateOrderFlashSaleRepo,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import {
  postBalanceOrderDebit,
  requestImmediateOrderAbort,
} from '../../worker/domains/orders/orders.wallet.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 94：即时秒杀中止双时间戳回补、异步风控秒杀切场阻断、CAS 失败保留风控标记与拼团停用/并发成团收敛', () => {
  let ctx: TestAppContext;
  let productId: number;
  let userId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w94-group', name: 'Wave94 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w94-cat', name: 'Wave94 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w94-flash-gb-prod',
        title: 'Wave94 Flash & GroupBuy Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'cards',
        deliveryType: 'auto',
        flashSalePrice: 50,
        flashSaleStartAt: '2026-01-01T00:00:00.000Z',
        flashSaleEndAt: '2027-01-01T00:00:00.000Z',
        flashSaleLimit: 5,
        flashSaleSold: 0,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 60,
        groupBuyHours: 24,
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [user] = await ctx.db
      .insert(users)
      .values({
        email: 'w94-buyer@example.com',
        passwordHash: 'hash',
        displayName: 'W94Buyer',
        balance: 500,
        promoBalance: 100,
      })
      .returning({ id: users.id });
    userId = user.id;
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. completeImmediateOrderAbort 必须解析 fs:<startAt>|<endAt> 双时间戳并精确回补同场次秒杀名额，跨场次严禁误扣新场次', async () => {
    const orderSameRound = 'ORD-W94-ABORT-SAME';
    await ctx.db.insert(orders).values({
      orderNo: orderSameRound,
      publicOrderNo: 'PUB-W94-ABORT-SAME',
      userId,
      productId,
      productTitle: 'Wave94 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'processing',
      contactEmail: 'w94-buyer@example.com',
      paymentMethod: 'balance',
      channel: 'web',
    });
    const debited1 = await postBalanceOrderDebit(ctx.db, {
      orderNo: orderSameRound,
      userId,
      amount: 100,
      note: 'W94 余额扣款测试',
    });
    expect(debited1).toBe(true);

    const claimed1 = await claimImmediateOrderFlashSaleRepo(ctx.db, orderSameRound, {
      productId,
      quantity: 2,
      expectedFlashSaleStartAt: '2026-01-01T00:00:00.000Z',
      expectedFlashSaleEndAt: '2027-01-01T00:00:00.000Z',
    });
    expect(claimed1).toBe(true);

    const afterClaim = await ctx.db
      .select({ flashSaleSold: products.flashSaleSold })
      .from(products)
      .where(eq(products.id, productId))
      .get();
    expect(afterClaim?.flashSaleSold).toBe(2);

    const aborted1 = await requestImmediateOrderAbort(ctx.db, orderSameRound);
    expect(aborted1).toBe(true);

    const [prodAfterSameAbort, userAfterSameAbort, leftoverEvts] = await Promise.all([
      ctx.db
        .select({ flashSaleSold: products.flashSaleSold })
        .from(products)
        .where(eq(products.id, productId))
        .get(),
      ctx.db.select({ balance: users.balance }).from(users).where(eq(users.id, userId)).get(),
      ctx.db
        .select({ eventKey: walletEvents.eventKey })
        .from(walletEvents)
        .where(
          inArray(walletEvents.eventKey, [
            balanceOrderFlashSaleKey(orderSameRound),
            balanceOrderFlashSaleStartKey(orderSameRound),
          ])
        ),
    ]);
    expect(prodAfterSameAbort?.flashSaleSold).toBe(0);
    expect(userAfterSameAbort?.balance).toBe(500);
    expect(leftoverEvts).toHaveLength(0);

    // 场景 B：同一 startAt 但 endAt 已切至新场次且新场次已售 3 件，旧场次订单中止不得倒扣新场次名额
    const orderRotated = 'ORD-W94-ABORT-ROTATED';
    await ctx.db.insert(orders).values({
      orderNo: orderRotated,
      publicOrderNo: 'PUB-W94-ABORT-ROTATED',
      userId,
      productId,
      productTitle: 'Wave94 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'processing',
      contactEmail: 'w94-buyer@example.com',
      paymentMethod: 'balance',
      channel: 'web',
    });
    await postBalanceOrderDebit(ctx.db, {
      orderNo: orderRotated,
      userId,
      amount: 100,
      note: 'W94 切场测试扣款',
    });
    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, orderRotated, {
        productId,
        quantity: 2,
      })
    ).toBe(true);

    // 商家保持 startAt 不变，将 endAt 切至新场次并重置 flashSaleSold = 3
    await ctx.db
      .update(products)
      .set({ flashSaleEndAt: '2027-06-01T00:00:00.000Z', flashSaleSold: 3 })
      .where(eq(products.id, productId));

    expect(await requestImmediateOrderAbort(ctx.db, orderRotated)).toBe(true);
    const prodAfterRotatedAbort = await ctx.db
      .select({ flashSaleSold: products.flashSaleSold })
      .from(products)
      .where(eq(products.id, productId))
      .get();
    expect(prodAfterRotatedAbort?.flashSaleSold).toBe(3);
  });

  it('2. 异步风控秒杀单放行校验 fulfillmentSnap.flashSaleEndAt 与空 startAt 切场，且 claimImmediateOrderFlashSaleRepo SQL 级绑定场次', async () => {
    // 设为无 startAt（开放起售）的秒杀场次
    await ctx.db
      .update(products)
      .set({
        flashSaleStartAt: '',
        flashSaleEndAt: '2027-02-01T00:00:00.000Z',
        flashSaleSold: 1,
      })
      .where(eq(products.id, productId));

    await ctx.db.insert(productCards).values({
      productId,
      ownerAgentId: 0,
      specId: 'default',
      cardContent: 'W94-CARD-001',
      status: 'available',
    });

    const orderNoEndRot = 'ORD-W94-ASYNC-END-ROT';
    const intentNoEndRot = 'PI-W94-ASYNC-END-ROT';
    await ctx.db.insert(paymentIntents).values({
      intentNo: intentNoEndRot,
      provider: 'stripe',
      bizType: 'order',
      bizRef: orderNoEndRot,
      amountCny: 50,
      payAmount: 50,
      status: 'paid',
      expiresAt: '2027-01-01T00:00:00.000Z',
      payloadJson: JSON.stringify({
        fulfillment: {
          isFlashSale: true,
          flashSaleStartAt: '',
          flashSaleEndAt: '2027-01-01T00:00:00.000Z',
        },
      }),
    });
    await ctx.db.insert(orders).values({
      orderNo: orderNoEndRot,
      publicOrderNo: 'PUB-W94-ASYNC-END-ROT',
      userId,
      productId,
      productTitle: 'Wave94 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'risk_review',
      contactEmail: 'w94-buyer@example.com',
      paymentMethod: 'stripe',
      paymentIntentNo: intentNoEndRot,
      channel: 'web',
    });

    const actor = {
      actorUserId: 1,
      actorEmail: 'admin@example.com',
      actorRole: 'super_admin' as const,
      ip: '127.0.0.1',
    };
    await expect(approveRiskOrder(ctx.env, actor, orderNoEndRot, 'https://shop.test')).rejects.toThrow(
      /原限时秒杀场次已切换结束/
    );

    // 场景 B：开放起售秒杀切为具名 startAt 新场次，即使 endAt 相同也必须拦截
    await ctx.db
      .update(products)
      .set({
        flashSaleStartAt: '2026-12-01T00:00:00.000Z',
        flashSaleEndAt: '2027-01-01T00:00:00.000Z',
      })
      .where(eq(products.id, productId));
    await expect(approveRiskOrder(ctx.env, actor, orderNoEndRot, 'https://shop.test')).rejects.toThrow(
      /原限时秒杀场次已切换结束/
    );

    // 场景 C：SQL 级 TOCTOU 防护——传入不匹配的 expectedFlashSaleEndAt 时原子拒绝占位
    const toctouClaim = await claimImmediateOrderFlashSaleRepo(ctx.db, 'ORD-W94-TOCTOU', {
      productId,
      quantity: 1,
      expectedFlashSaleStartAt: '2026-12-01T00:00:00.000Z',
      expectedFlashSaleEndAt: '2027-09-09T00:00:00.000Z',
    });
    expect(toctouClaim).toBe(false);
    const prodSnap = await ctx.db
      .select({ flashSaleSold: products.flashSaleSold })
      .from(products)
      .where(eq(products.id, productId))
      .get();
    expect(prodSnap?.flashSaleSold).toBe(1);
  });

  it('3. completeAdminOrderFulfillRepo 因并发退款 CAS 失败时，严禁提前清除 processing 态订单的风控秒杀/拼团/选号标记', async () => {
    const orderNo = 'ORD-W94-CAS-KEEP-RISK';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W94-CAS-KEEP-RISK',
      userId,
      productId,
      productTitle: 'Wave94 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      status: 'risk_review',
      contactEmail: 'w94-buyer@example.com',
      paymentMethod: 'balance',
      channel: 'web',
    });
    await ctx.db.batch([
      buildMarkImmediateRiskFlashSaleStatement(
        ctx.db,
        orderNo,
        1,
        '2026-01-01T00:00:00.000Z',
        '2027-01-01T00:00:00.000Z'
      ),
      buildMarkImmediateRiskGroupBuyStatement(ctx.db, orderNo, -1),
      buildMarkImmediateRiskSelectedCardStatement(ctx.db, orderNo, 999),
    ]);

    // 模拟管理员已加锁进入 processing，同时存在一笔在途退款导致 CAS 失败
    await ctx.db.update(orders).set({ status: 'processing' }).where(eq(orders.orderNo, orderNo));
    await ctx.db.insert(orderRefunds).values({
      operationId: 'OP-W94-CONCURRENT',
      orderNo,
      siteAgentId: 0,
      mode: 'automatic',
      route: 'wallet',
      status: 'pending',
      provider: 'balance',
      paymentIntentNo: '',
      originalPayment: 'balance',
      currency: 'CNY',
      amount: 50,
      amountCny: 50,
      providerRefundId: '',
      proofReference: '',
      completionToken: 'TOK-W94-CONCURRENT',
    });

    const ok = await completeAdminOrderFulfillRepo(ctx.db, orderNo, {
      status: 'delivered',
      deliveredPayload: 'SHOULD-NOT-WRITE',
    });
    expect(ok).toBe(false);

    const remainingRiskMarkers = await ctx.db
      .select({ eventKey: walletEvents.eventKey })
      .from(walletEvents)
      .where(
        inArray(walletEvents.eventKey, [
          balanceOrderRiskFlashSaleKey(orderNo),
          balanceOrderRiskGroupBuyKey(orderNo),
          balanceOrderRiskSelectedCardKey(orderNo),
        ])
      );
    expect(remainingRiskMarkers).toHaveLength(3);
  });

  it('4. 拼团停用后延迟开团单自动退款并回滚优惠券（零幽灵团），且成团 CAS 落败重入仍收敛 completed 与交付状态', async () => {
    // 场景 A：商品关闭拼团后，延迟支付/风控放行的 mode='start' 必须直接原子退款并回滚优惠券，严禁创建 open 幽灵团
    const [cpn] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W94GB10',
        name: 'W94 拼团优惠券',
        discountType: 'fixed',
        discountValue: 10,
        minOrderAmount: 0,
        maxUses: 5,
        usedCount: 0,
        isActive: 1,
      })
      .returning({ id: coupons.id });

    const disabledOrderNo = 'ORD-W94-GB-DISABLED';
    await ctx.db.insert(orders).values({
      orderNo: disabledOrderNo,
      publicOrderNo: 'PUB-W94-GB-DISABLED',
      userId,
      productId,
      productTitle: 'Wave94 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 50,
      couponCode: 'W94GB10',
      status: 'processing',
      contactEmail: 'w94-buyer@example.com',
      paymentMethod: 'demo_instant',
      channel: 'web',
    });
    expect(await claimDirectOrderCoupon(ctx.db, disabledOrderNo, cpn.id)).toBe(true);

    await ctx.db.update(products).set({ groupBuyEnabled: 0 }).where(eq(products.id, productId));
    const disabledProd = await ctx.db.select().from(products).where(eq(products.id, productId)).get();
    if (!disabledProd) throw new Error('expected disabled product');

    const startRes = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: disabledProd,
      specId: 'default',
      orderNo: disabledOrderNo,
      user: { id: userId, displayName: 'W94Buyer', email: 'w94-buyer@example.com' },
      contactEmail: 'w94-buyer@example.com',
      paidAmount: 50,
      promoUsedAmount: 0,
      mode: 'start',
      originUrl: 'https://shop.test',
      couponRollback: { kind: 'direct', couponId: cpn.id },
    });
    expect(startRes.refundedOnJoinConflict).toBe(true);
    expect(startRes.finalOrderStatus).toBe('refunded');

    const [sessionsCreated, cpnAfter, userAfter, orderAfter] = await Promise.all([
      ctx.db.select().from(groupBuySessions).where(eq(groupBuySessions.productId, productId)),
      ctx.db.select({ usedCount: coupons.usedCount }).from(coupons).where(eq(coupons.id, cpn.id)).get(),
      ctx.db.select({ balance: users.balance }).from(users).where(eq(users.id, userId)).get(),
      ctx.db.select({ status: orders.status }).from(orders).where(eq(orders.orderNo, disabledOrderNo)).get(),
    ]);
    expect(sessionsCreated).toHaveLength(0);
    expect(cpnAfter?.usedCount).toBe(0);
    expect(userAfter?.balance).toBe(550);
    expect(orderAfter?.status).toBe('refunded');

    // 场景 B：重新开启拼团，两单已入团且场次已被并发任务置为 completed 时，重入 commitPaidGroupBuyOrder 必须返回 completed=true 并完成发卡
    await ctx.db.update(products).set({ groupBuyEnabled: 1 }).where(eq(products.id, productId));
    const enabledProd = await ctx.db.select().from(products).where(eq(products.id, productId)).get();
    if (!enabledProd) throw new Error('expected enabled product');
    await ctx.db.insert(productCards).values([
      { productId, ownerAgentId: 0, specId: 'default', cardContent: 'W94-GB-CARD-1', status: 'available' },
      { productId, ownerAgentId: 0, specId: 'default', cardContent: 'W94-GB-CARD-2', status: 'available' },
    ]);

    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW94CONVERGE',
        siteAgentId: 0,
        productId,
        specId: 'default',
        leaderUserId: userId,
        leaderName: 'W94Buyer',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 60,
        status: 'completed',
        expiresAt: '2027-01-01T00:00:00.000Z',
        completedAt: '2026-12-15T00:00:00.000Z',
      })
      .returning();

    const convergeOrderNo = 'ORD-W94-GB-CONVERGE';
    await ctx.db.insert(orders).values({
      orderNo: convergeOrderNo,
      publicOrderNo: 'PUB-W94-GB-CONVERGE',
      userId,
      productId,
      productTitle: 'Wave94 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      status: 'grouping',
      groupBuySessionId: session.id,
      contactEmail: 'w94-buyer@example.com',
      paymentMethod: 'balance',
      channel: 'web',
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId,
      orderNo: convergeOrderNo,
      email: 'w94-buyer@example.com',
      paidAmount: 60,
      promoUsedAmount: 0,
      status: 'paid',
    });

    const convergeRes = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: enabledProd,
      specId: 'default',
      orderNo: convergeOrderNo,
      user: { id: userId, displayName: 'W94Buyer', email: 'w94-buyer@example.com' },
      contactEmail: 'w94-buyer@example.com',
      paidAmount: 60,
      promoUsedAmount: 0,
      mode: 'join',
      groupBuyCode: 'GBW94CONVERGE',
      originUrl: 'https://shop.test',
    });
    expect(convergeRes.refundedOnJoinConflict).toBe(false);
    if (!convergeRes.refundedOnJoinConflict) {
      expect(convergeRes.completed).toBe(true);
      expect(convergeRes.session.status).toBe('completed');
      expect(convergeRes.finalOrderStatus).toBe('delivered');
      expect(convergeRes.deliveredPayload).toMatch(/^W94-GB-CARD-/);
    }
  });
});
