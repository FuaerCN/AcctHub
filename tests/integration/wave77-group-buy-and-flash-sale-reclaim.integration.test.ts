import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  categories,
  categoryGroups,
  groupBuyMembers,
  groupBuySessions,
  orderRefunds,
  orders,
  paymentIntents,
  products,
  users,
} from '../../worker/db/schema/index';
import {
  listExpiredOpenGroupBuysRepo,
  reconcileUnrefundableExpiredMemberRepo,
  updateGroupBuyOrderFulfilledRepo,
} from '../../worker/domains/commerce/group-buy.repo';
import {
  claimImmediateOrderFlashSaleRepo,
  parseFlashSaleRoundMarker,
  rollbackImmediateOrderFlashSaleRepo,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import {
  claimFlashSaleWithCheckpointRepo,
  rollbackFlashSaleWithCheckpointRepo,
} from '../../worker/domains/payment/payment.fulfill.repo';
import { prepareRefundInventoryRollbackPlan } from '../../worker/domains/refund/refund-inventory.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 77：秒杀空 startAt 跨场次回补隔离、超时拼团队头防阻塞与成团发卡退款互斥', () => {
  let ctx: TestAppContext;
  let productId: number;
  let userId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w77-group', name: 'Wave77 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w77-cat', name: 'Wave77 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w77-flash-gb-prod',
        title: 'Wave77 Flash & GroupBuy Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'auto_cards',
        deliveryType: 'card',
        flashSalePrice: 50,
        flashSaleStartAt: '',
        flashSaleEndAt: '2099-12-14T10:00:00Z',
        flashSaleLimit: 10,
        flashSaleSold: 0,
        groupBuyEnabled: 1,
        groupBuyPrice: 60,
        groupBuySize: 2,
        groupBuyHours: 24,
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [u] = await ctx.db
      .insert(users)
      .values({
        email: 'w77-buyer@example.test',
        passwordHash: 'hash',
        displayName: 'W77Buyer',
        role: 'user',
        balance: 500,
      })
      .returning({ id: users.id });
    userId = u.id;
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 异步秒杀拒绝非正数名额，且空 startAt 仅切换 endAt 时旧场次回滚不污染新场次销量', async () => {
    const intentNo = 'PI-W77-FLASH-01';
    const leaseToken = 'lease-w77-01';
    const futureLease = '2099-12-31 23:59:59';
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: 'ORD-W77-FLASH-01',
      userId,
      siteAgentId: 0,
      provider: 'stripe',
      amountCny: 100,
      payAmount: 100,
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: leaseToken,
      fulfillLeaseUntil: futureLease,
      payloadJson: JSON.stringify({
        fulfillment: {
          isFlashSale: true,
          flashSaleStartAt: '',
          flashSaleEndAt: '2099-12-14T10:00:00Z',
        },
      }),
      expiresAt: '2099-12-31T23:59:59Z',
    });

    const lease = { intentNo, token: leaseToken };
    expect(
      await claimFlashSaleWithCheckpointRepo(ctx.db, {
        productId,
        qty: 0,
        lease,
        expectedFlashSaleStartAt: '',
        expectedFlashSaleEndAt: '2099-12-14T10:00:00Z',
      })
    ).toBe(false);

    const claimed = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId,
      qty: 2,
      lease,
      expectedFlashSaleStartAt: '',
      expectedFlashSaleEndAt: '2099-12-14T10:00:00Z',
    });
    expect(claimed).toBe(true);

    const [pAfterClaim] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(pAfterClaim.flashSaleSold).toBe(2);

    // 管理员保持 startAt='' 不变，开启第二轮秒杀（新 endAt，已售 3 件）
    await ctx.db
      .update(products)
      .set({ flashSaleEndAt: '2099-12-20T20:00:00Z', flashSaleSold: 3 })
      .where(eq(products.id, productId));

    // 旧场次回滚不应扣减新场次的 flashSaleSold，且应清除旧断点
    await rollbackFlashSaleWithCheckpointRepo(ctx.db, { productId, lease });
    const [pAfterRollback] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(pAfterRollback.flashSaleSold).toBe(3);

    const [intentAfter] = await ctx.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, intentNo));
    const parsedPayload = JSON.parse(intentAfter.payloadJson) as Record<string, unknown>;
    expect(parsedPayload.fulfill_flash_sale_claimed).toBeUndefined();
    expect(parsedPayload.fulfill_flash_sale_end_at).toBeUndefined();
  });

  it('2. 即时秒杀双时间戳标记防空 startAt 跨场次回补串味，同场次回滚准确归还名额', async () => {
    expect(parseFlashSaleRoundMarker('fs:|2099-12-14T10:00:00Z')).toEqual({
      startAt: '',
      endAt: '2099-12-14T10:00:00Z',
    });
    expect(parseFlashSaleRoundMarker('fs:2099-12-10T00:00:00Z')).toEqual({
      startAt: '2099-12-10T00:00:00Z',
      endAt: null,
    });

    const orderNo1 = 'ORD-W77-INSTANT-01';
    const ok1 = await claimImmediateOrderFlashSaleRepo(ctx.db, orderNo1, {
      productId,
      quantity: 2,
    });
    expect(ok1).toBe(true);

    // 预检退款计划同时携带 instantFlashStartAt 与 instantFlashEndAt
    await ctx.db.insert(orders).values({
      orderNo: orderNo1,
      publicOrderNo: orderNo1,
      userId,
      productId,
      productTitle: 'Wave77 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      contactEmail: 'w77-buyer@example.test',
      status: 'fulfillment_failed',
    });
    const [ord1] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo1));
    const plan = await prepareRefundInventoryRollbackPlan(ctx.db, ord1);
    expect(plan.instantFlashClaimedQty).toBe(2);
    expect(plan.instantFlashStartAt).toBe('');
    expect(plan.instantFlashEndAt).toBe('2099-12-14T10:00:00Z');

    // 切换至第二轮秒杀（startAt 仍为空，仅 endAt 变化）后回滚第一轮即时单 -> 不得扣减新场次销量
    await ctx.db
      .update(products)
      .set({ flashSaleEndAt: '2099-12-25T20:00:00Z', flashSaleSold: 4 })
      .where(eq(products.id, productId));
    await rollbackImmediateOrderFlashSaleRepo(ctx.db, orderNo1, productId);
    const [pRound2] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(pRound2.flashSaleSold).toBe(4);

    // 同场次即时单抢占并回滚 -> 准确归还名额（4 -> 6 -> 4）
    const orderNo2 = 'ORD-W77-INSTANT-02';
    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, orderNo2, {
        productId,
        quantity: 2,
      })
    ).toBe(true);
    await rollbackImmediateOrderFlashSaleRepo(ctx.db, orderNo2, productId);
    const [pRestored] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(pRestored.flashSaleSold).toBe(4);
  });

  it('3. 超时拼团 reconcileUnrefundableExpiredMemberRepo 收敛 upstream_pending 与 fulfillment_failed 消除队头死循环', async () => {
    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW77EXP01',
        siteAgentId: 0,
        productId,
        specId: 'default',
        leaderUserId: userId,
        leaderName: 'W77Buyer',
        requiredSize: 3,
        currentSize: 2,
        groupPrice: 60,
        status: 'expired_refunded',
        expiresAt: '2026-01-01T00:00:00Z',
      })
      .returning();

    const ordUp = 'ORD-W77-GB-UP';
    const ordFail = 'ORD-W77-GB-FAIL';
    await ctx.db.insert(orders).values([
      {
        orderNo: ordUp,
        publicOrderNo: ordUp,
        userId,
        productId,
        productTitle: 'Wave77 Flash & GroupBuy Product',
        specId: 'default',
        specName: '默认规格',
        quantity: 1,
        unitPrice: 60,
        totalAmount: 60,
        contactEmail: 'w77-buyer@example.test',
        status: 'upstream_pending',
        groupBuySessionId: session.id,
      },
      {
        orderNo: ordFail,
        publicOrderNo: ordFail,
        userId,
        productId,
        productTitle: 'Wave77 Flash & GroupBuy Product',
        specId: 'default',
        specName: '默认规格',
        quantity: 1,
        unitPrice: 60,
        totalAmount: 60,
        contactEmail: 'w77-buyer@example.test',
        status: 'fulfillment_failed',
        groupBuySessionId: session.id,
      },
    ]);

    const [m1, m2] = await ctx.db
      .insert(groupBuyMembers)
      .values([
        {
          sessionId: session.id,
          userId,
          orderNo: ordUp,
          email: 'w77-buyer@example.test',
          paidAmount: 60,
          promoUsedAmount: 0,
          status: 'paid',
        },
        {
          sessionId: session.id,
          userId: userId + 999,
          orderNo: ordFail,
          email: 'w77-other@example.test',
          paidAmount: 60,
          promoUsedAmount: 0,
          status: 'paid',
        },
      ])
      .returning();

    expect(
      await reconcileUnrefundableExpiredMemberRepo(ctx.db, {
        memberId: m1.id,
        orderNo: ordUp,
        userId,
        reason: '超时收敛',
      })
    ).toBe(true);
    expect(
      await reconcileUnrefundableExpiredMemberRepo(ctx.db, {
        memberId: m2.id,
        orderNo: ordFail,
        userId: userId + 999,
        reason: '超时收敛',
      })
    ).toBe(true);

    const [m1After] = await ctx.db.select().from(groupBuyMembers).where(eq(groupBuyMembers.id, m1.id));
    const [m2After] = await ctx.db.select().from(groupBuyMembers).where(eq(groupBuyMembers.id, m2.id));
    expect(m1After.status).toBe('fulfilled');
    expect(m2After.status).toBe('refunded');

    // 不再重复出现在超时待退队列中
    const pendingExpired = await listExpiredOpenGroupBuysRepo(ctx.db, new Date().toISOString());
    expect(pendingExpired.some((s) => s.id === session.id)).toBe(false);
  });

  it('4. 拼团成团发卡 CAS 严禁覆盖存在在途退款记录的订单', async () => {
    const orderNo = 'ORD-W77-GB-REFUND-RACE';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      userId,
      productId,
      productTitle: 'Wave77 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      contactEmail: 'w77-buyer@example.test',
      status: 'processing',
    });
    await ctx.db.insert(orderRefunds).values({
      orderNo,
      operationId: 'op-w77-race-01',
      siteAgentId: 0,
      mode: 'automatic',
      route: 'wallet',
      status: 'pending',
      provider: 'wallet',
      paymentIntentNo: null,
      originalPayment: 'balance',
      currency: 'CNY',
      amount: 60,
      amountCny: 60,
    });

    const delivered = await updateGroupBuyOrderFulfilledRepo(ctx.db, orderNo, {
      status: 'delivered',
      deliveredPayload: 'SHOULD-NOT-DELIVER',
    });
    expect(delivered).toBe(false);

    const [ordAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ordAfter.status).toBe('processing');
    expect(ordAfter.deliveredPayload).toBe('');
  });
});
