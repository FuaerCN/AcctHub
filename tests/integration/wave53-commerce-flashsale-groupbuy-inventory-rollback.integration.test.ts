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
  walletEvents,
} from '../../worker/db/schema/index';
import { readWalletEvent, walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { joinGroupBuySessionAtomicRepo } from '../../worker/domains/commerce/group-buy.repo';
import { commitPaidGroupBuyOrder } from '../../worker/domains/commerce/group-buy.service';
import {
  balanceOrderFlashSaleKey,
  balanceOrderFlashSaleStartKey,
  claimImmediateOrderFlashSaleRepo,
  rollbackImmediateOrderFlashSaleRepo,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { completeImmediateOrderAbort } from '../../worker/domains/orders/orders.wallet.repo';
import {
  claimFlashSaleWithCheckpointRepo,
  rollbackFlashSaleWithCheckpointRepo,
} from '../../worker/domains/payment/payment.fulfill.repo';
import { finishOrderRefund } from '../../worker/domains/refund/refund.repo';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 53：跨场次秒杀退款/中止回滚隔离与拼团原子入座守卫', () => {
  let ctx: TestAppContext;
  let userId: number;
  let categoryId: number;

  beforeEach(async () => {
    ctx = await createTestApp();
    const [u] = await ctx.db
      .insert(users)
      .values({
        email: 'wave53-buyer@accthub.local',
        passwordHash: 'hashed-pass',
        displayName: 'Wave53Buyer',
        role: 'user',
        balance: 500,
      })
      .returning();
    if (!u) throw new Error('failed to seed user');
    userId = u.id;

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ name: 'Wave53 Group', slug: 'wave53-group', sortOrder: 1 })
      .returning();
    if (!grp) throw new Error('failed to seed category group');
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, name: 'Wave53 Cat', slug: 'wave53-cat', sortOrder: 1 })
      .returning();
    if (!cat) throw new Error('failed to seed category');
    categoryId = cat.id;
  });

  afterEach(async () => {
    await ctx.close();
  });

  async function seedFlashProduct(slug: string, startAt: string, endAt: string, sold = 0, limit = 5) {
    const [p] = await ctx.db
      .insert(products)
      .values({
        categoryId,
        title: `Flash ${slug}`,
        slug,
        basePrice: 100,
        flashSalePrice: 50,
        flashSaleStartAt: startAt,
        flashSaleEndAt: endAt,
        flashSaleLimit: limit,
        flashSaleSold: sold,
        stockMode: 'cards',
        isActive: 1,
      })
      .returning();
    if (!p) throw new Error('failed to seed flash product');
    return p;
  }

  async function seedRefundRow(orderNo: string, amountCny: number, provider = 'balance') {
    const [row] = await ctx.db
      .insert(orderRefunds)
      .values({
        orderNo,
        operationId: `op-${orderNo}`,
        siteAgentId: 0,
        mode: 'manual',
        route: 'wallet_compensation',
        status: 'pending',
        provider,
        originalPayment: `orig-${orderNo}`,
        currency: 'CNY',
        amount: amountCny,
        amountCny,
      })
      .returning();
    if (!row) throw new Error('failed to seed refund row');
    return row;
  }

  async function seedOrderAbortRequest(orderNo: string) {
    await ctx.db.insert(walletEvents).values({
      eventKey: walletEventKey('order-abort-request', orderNo),
      attemptId: `abort-${orderNo}`,
      amount: 0,
    });
  }

  it('即时单与异步单在秒杀切场后退款，严禁误扣新场次 flash_sale_sold；同场次退款仍精确回补', async () => {
    const round1Start = '2026-01-01 00:00:00';
    const round2Start = '2026-06-01 00:00:00';
    const farEnd = '2099-12-31 23:59:59';

    // 1. 即时单跨场次 vs 同场次退款
    const instantProd = await seedFlashProduct('w53-instant-flash', round1Start, farEnd, 0, 10);
    const instantR1OrderNo = 'ORD-W53-INST-R1';
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: instantR1OrderNo,
      userId,
      productId: instantProd.id,
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'fulfillment_failed',
      paymentMethod: 'balance',
      contactEmail: 'wave53-buyer@accthub.local',
    });

    const claimedR1 = await claimImmediateOrderFlashSaleRepo(ctx.db, instantR1OrderNo, {
      productId: instantProd.id,
      quantity: 2,
      skipTimeWindowCheck: true,
    });
    expect(claimedR1).toBe(true);

    // 验证第一场起始时间锚点已落库
    const r1StartEvt = await ctx.db
      .select({ attemptId: walletEvents.attemptId })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderFlashSaleStartKey(instantR1OrderNo)))
      .get();
    expect(r1StartEvt?.attemptId).toBe(`fs:${round1Start}|2099-12-31 23:59:59`);

    // 商家切换第二场秒杀并已售出 1 件
    await ctx.db
      .update(products)
      .set({ flashSaleStartAt: round2Start, flashSaleSold: 1 })
      .where(eq(products.id, instantProd.id));

    // 退第一场未交付订单：不得扣减第二场 flashSaleSold
    const r1Refund = await seedRefundRow(instantR1OrderNo, 100);
    const [r1Order] = await ctx.db.select().from(orders).where(eq(orders.orderNo, instantR1OrderNo));
    if (!r1Order) throw new Error('missing r1Order');
    await finishOrderRefund(ctx.env.DB, r1Order, r1Refund);

    const [prodAfterR1Refund] = await ctx.db.select().from(products).where(eq(products.id, instantProd.id));
    expect(prodAfterR1Refund?.flashSaleSold).toBe(1);
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleKey(instantR1OrderNo))).toBeUndefined();
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleStartKey(instantR1OrderNo))).toBeUndefined();

    // 同场次（第二场）下单并退款：应精确回补 2 个名额
    const instantR2OrderNo = 'ORD-W53-INST-R2';
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: instantR2OrderNo,
      userId,
      productId: instantProd.id,
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'fulfillment_failed',
      paymentMethod: 'balance',
      contactEmail: 'wave53-buyer@accthub.local',
    });
    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, instantR2OrderNo, {
        productId: instantProd.id,
        quantity: 2,
        skipTimeWindowCheck: true,
      })
    ).toBe(true);
    const [prodAfterR2Claim] = await ctx.db.select().from(products).where(eq(products.id, instantProd.id));
    expect(prodAfterR2Claim?.flashSaleSold).toBe(3);

    const r2Refund = await seedRefundRow(instantR2OrderNo, 100);
    const [r2Order] = await ctx.db.select().from(orders).where(eq(orders.orderNo, instantR2OrderNo));
    if (!r2Order) throw new Error('missing r2Order');
    await finishOrderRefund(ctx.env.DB, r2Order, r2Refund);
    const [prodAfterR2Refund] = await ctx.db.select().from(products).where(eq(products.id, instantProd.id));
    expect(prodAfterR2Refund?.flashSaleSold).toBe(1);

    // 2. 异步单跨场次 vs 同场次退款
    const asyncProd = await seedFlashProduct('w53-async-flash', round1Start, farEnd, 0, 10);
    const asyncR1IntentNo = 'PI-W53-ASYNC-R1';
    const asyncR1OrderNo = 'ORD-W53-ASYNC-R1';
    await ctx.db.insert(paymentIntents).values({
      intentNo: asyncR1IntentNo,
      bizType: 'order',
      provider: 'alipay_f2f',
      userId,
      bizRef: asyncR1OrderNo,
      amountCny: 100,
      payAmount: 100,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: 'lease-r1',
      fulfillLeaseUntil: farEnd,
      payloadJson: JSON.stringify({}),
      expiresAt: farEnd,
    });
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: asyncR1OrderNo,
      userId,
      productId: asyncProd.id,
      quantity: 2,
      unitPrice: 50,
      totalAmount: 100,
      status: 'fulfillment_failed',
      paymentMethod: 'alipay_f2f',
      paymentIntentNo: asyncR1IntentNo,
      contactEmail: 'wave53-buyer@accthub.local',
    });

    const asyncClaimedR1 = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId: asyncProd.id,
      qty: 2,
      lease: { intentNo: asyncR1IntentNo, token: 'lease-r1' },
    });
    expect(asyncClaimedR1).toBe(true);

    // 切换第二场并售出 1 件
    await ctx.db
      .update(products)
      .set({ flashSaleStartAt: round2Start, flashSaleSold: 1 })
      .where(eq(products.id, asyncProd.id));

    const asyncR1Refund = await seedRefundRow(asyncR1OrderNo, 100, 'alipay_f2f');
    const [asyncR1Order] = await ctx.db.select().from(orders).where(eq(orders.orderNo, asyncR1OrderNo));
    if (!asyncR1Order) throw new Error('missing asyncR1Order');
    await finishOrderRefund(ctx.env.DB, asyncR1Order, asyncR1Refund);

    const [asyncProdAfterR1] = await ctx.db.select().from(products).where(eq(products.id, asyncProd.id));
    expect(asyncProdAfterR1?.flashSaleSold).toBe(1);
    const [r1IntentRow] = await ctx.db
      .select({ payloadJson: paymentIntents.payloadJson })
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, asyncR1IntentNo));
    const parsedPayload = JSON.parse(r1IntentRow?.payloadJson || '{}') as Record<string, unknown>;
    expect(parsedPayload.fulfill_flash_sale_claimed).toBeUndefined();
    expect(parsedPayload.fulfill_flash_sale_start_at).toBeUndefined();
  });

  it('跨场次中止与断点回滚（completeImmediateOrderAbort / rollbackImmediateOrderFlashSaleRepo / rollbackFlashSaleWithCheckpointRepo）严防误扣新场次', async () => {
    const round1Start = '2026-02-01 00:00:00';
    const round2Start = '2026-07-01 00:00:00';
    const farEnd = '2099-12-31 23:59:59';

    // 1. completeImmediateOrderAbort 跨场次隔离
    const prodA = await seedFlashProduct('w53-abort-flash', round1Start, farEnd, 0, 10);
    const abortOrderNo = 'ORD-W53-ABORT-R1';
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: abortOrderNo,
      userId,
      productId: prodA.id,
      quantity: 3,
      unitPrice: 50,
      totalAmount: 150,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: 'wave53-buyer@accthub.local',
    });
    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, abortOrderNo, {
        productId: prodA.id,
        quantity: 3,
        skipTimeWindowCheck: true,
      })
    ).toBe(true);

    // 切换到第二场且已售 1 件
    await ctx.db
      .update(products)
      .set({ flashSaleStartAt: round2Start, flashSaleSold: 1 })
      .where(eq(products.id, prodA.id));

    await seedOrderAbortRequest(abortOrderNo);
    const aborted = await completeImmediateOrderAbort(ctx.db, abortOrderNo);
    expect(aborted).toBe(true);

    const [prodAAfter] = await ctx.db.select().from(products).where(eq(products.id, prodA.id));
    expect(prodAAfter?.flashSaleSold).toBe(1);
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleKey(abortOrderNo))).toBeUndefined();
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleStartKey(abortOrderNo))).toBeUndefined();

    // 2. rollbackImmediateOrderFlashSaleRepo 跨场次隔离
    const prodB = await seedFlashProduct('w53-imm-rb', round1Start, farEnd, 0, 10);
    const rbOrderNo = 'ORD-W53-IMMRB-R1';
    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, rbOrderNo, {
        productId: prodB.id,
        quantity: 2,
        skipTimeWindowCheck: true,
      })
    ).toBe(true);
    await ctx.db
      .update(products)
      .set({ flashSaleStartAt: round2Start, flashSaleSold: 1 })
      .where(eq(products.id, prodB.id));

    await rollbackImmediateOrderFlashSaleRepo(ctx.db, rbOrderNo, prodB.id);
    const [prodBAfter] = await ctx.db.select().from(products).where(eq(products.id, prodB.id));
    expect(prodBAfter?.flashSaleSold).toBe(1);
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleStartKey(rbOrderNo))).toBeUndefined();

    // 3. rollbackFlashSaleWithCheckpointRepo 跨场次隔离 + 同场次回滚
    const prodC = await seedFlashProduct('w53-async-rb', round1Start, farEnd, 0, 10);
    const intentR1 = 'PI-W53-RB-R1';
    await ctx.db.insert(paymentIntents).values({
      intentNo: intentR1,
      bizType: 'order',
      provider: 'alipay_f2f',
      userId,
      bizRef: 'ORD-W53-RB-R1',
      amountCny: 100,
      payAmount: 100,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: 'lease-rb-r1',
      fulfillLeaseUntil: farEnd,
      payloadJson: JSON.stringify({}),
      expiresAt: farEnd,
    });
    expect(
      await claimFlashSaleWithCheckpointRepo(ctx.db, {
        productId: prodC.id,
        qty: 2,
        lease: { intentNo: intentR1, token: 'lease-rb-r1' },
      })
    ).toBe(true);

    await ctx.db
      .update(products)
      .set({ flashSaleStartAt: round2Start, flashSaleSold: 1 })
      .where(eq(products.id, prodC.id));

    await rollbackFlashSaleWithCheckpointRepo(ctx.db, {
      productId: prodC.id,
      lease: { intentNo: intentR1, token: 'lease-rb-r1' },
    });
    const [prodCAfterCross] = await ctx.db.select().from(products).where(eq(products.id, prodC.id));
    expect(prodCAfterCross?.flashSaleSold).toBe(1);

    // 同场次回滚应恢复名额
    const intentR2 = 'PI-W53-RB-R2';
    await ctx.db.insert(paymentIntents).values({
      intentNo: intentR2,
      bizType: 'order',
      provider: 'alipay_f2f',
      userId,
      bizRef: 'ORD-W53-RB-R2',
      amountCny: 100,
      payAmount: 100,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: 'lease-rb-r2',
      fulfillLeaseUntil: farEnd,
      payloadJson: JSON.stringify({}),
      expiresAt: farEnd,
    });
    expect(
      await claimFlashSaleWithCheckpointRepo(ctx.db, {
        productId: prodC.id,
        qty: 2,
        lease: { intentNo: intentR2, token: 'lease-rb-r2' },
      })
    ).toBe(true);
    await rollbackFlashSaleWithCheckpointRepo(ctx.db, {
      productId: prodC.id,
      lease: { intentNo: intentR2, token: 'lease-rb-r2' },
    });
    const [prodCAfterSame] = await ctx.db.select().from(products).where(eq(products.id, prodC.id));
    expect(prodCAfterSame?.flashSaleSold).toBe(1);
  });

  it('拼团原子入座守卫阻断已退款/已中止订单制造幽灵满团，并在开团失败时清理 0 人空团', async () => {
    const farEnd = '2099-12-31T23:59:59.000Z';
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        categoryId,
        title: 'GroupBuy Guard Product',
        slug: 'w53-gb-guard',
        basePrice: 100,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 60,
        groupBuyHours: 24,
        stockMode: 'cards',
        isActive: 1,
      })
      .returning();
    if (!gbProd) throw new Error('failed to seed group buy product');

    // 创建一个 1/2 的开放拼团
    const [openSession] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW53OPEN',
        siteAgentId: 0,
        productId: gbProd.id,
        specId: '',
        leaderUserId: userId,
        leaderName: 'Leader',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 60,
        status: 'open',
        expiresAt: farEnd,
      })
      .returning();
    if (!openSession) throw new Error('failed to seed open session');

    const [buyer2] = await ctx.db
      .insert(users)
      .values({
        email: 'wave53-buyer2@accthub.local',
        passwordHash: 'hashed-pass',
        displayName: 'Wave53Buyer2',
        role: 'user',
        balance: 200,
      })
      .returning();
    if (!buyer2) throw new Error('failed to seed buyer2');

    // 场景 A：订单已为 refunded，尝试 joinGroupBuySessionAtomicRepo 必须失败
    const refundedOrderNo = 'ORD-W53-GB-REFUNDED';
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: refundedOrderNo,
      userId: buyer2.id,
      productId: gbProd.id,
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      status: 'refunded',
      paymentMethod: 'balance',
      contactEmail: buyer2.email,
    });

    const joinRefunded = await joinGroupBuySessionAtomicRepo(ctx.db, {
      sessionId: openSession.id,
      userId: buyer2.id,
      orderNo: refundedOrderNo,
      email: buyer2.email,
      paidAmount: 60,
      promoUsedAmount: 0,
      nowIso: new Date().toISOString(),
    });
    expect(joinRefunded.joined).toBe(false);

    // 场景 B：订单为 processing 但已写入 order-abort-request，同样禁止入座
    const abortedOrderNo = 'ORD-W53-GB-ABORTED';
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: abortedOrderNo,
      userId: buyer2.id,
      productId: gbProd.id,
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: buyer2.email,
    });
    await seedOrderAbortRequest(abortedOrderNo);

    const joinAborted = await joinGroupBuySessionAtomicRepo(ctx.db, {
      sessionId: openSession.id,
      userId: buyer2.id,
      orderNo: abortedOrderNo,
      email: buyer2.email,
      paidAmount: 60,
      promoUsedAmount: 0,
      nowIso: new Date().toISOString(),
    });
    expect(joinAborted.joined).toBe(false);

    // 核实原团仍是 1/2 且无幽灵成员
    const [sessionAfter] = await ctx.db
      .select()
      .from(groupBuySessions)
      .where(eq(groupBuySessions.id, openSession.id));
    expect(sessionAfter?.currentSize).toBe(1);
    const ghostMembers = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.sessionId, openSession.id));
    expect(ghostMembers).toHaveLength(0);

    // 场景 C：mode='start' 开团但订单已有 abort-request，失败后必须清理 0 人空团
    const startFailOrderNo = 'ORD-W53-GB-START-FAIL';
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: startFailOrderNo,
      userId: buyer2.id,
      productId: gbProd.id,
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: buyer2.email,
    });
    await seedOrderAbortRequest(startFailOrderNo);

    const startRes = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: gbProd,
      specId: '',
      orderNo: startFailOrderNo,
      user: { id: buyer2.id, displayName: buyer2.displayName, email: buyer2.email },
      contactEmail: buyer2.email,
      paidAmount: 60,
      promoUsedAmount: 0,
      mode: 'start',
      originUrl: 'https://test.accthub.local',
    });
    expect(startRes.refundedOnJoinConflict).toBe(true);

    // 确认没有遗留任何 0 人 open 空团（全表仅剩 openSession 这一条）
    const remainingSessions = await ctx.db.select().from(groupBuySessions);
    expect(remainingSessions).toHaveLength(1);
    expect(remainingSessions[0]?.id).toBe(openSession.id);
  });

  it('拼团场次 expired_refunded 幂等重入时，同批原子退单并将 group_buy_members.status 收敛为 refunded', async () => {
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        categoryId,
        title: 'GroupBuy Reentry Product',
        slug: 'w53-gb-reentry',
        basePrice: 100,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 40,
        groupBuyHours: 24,
        stockMode: 'cards',
        isActive: 1,
      })
      .returning();
    if (!gbProd) throw new Error('failed to seed group buy product');

    const reentryOrderNo = 'ORD-W53-GB-EXPIRED-REENTRY';
    await ctx.db.insert(orders).values({
      productTitle: 'Wave53 Item',
      orderNo: reentryOrderNo,
      userId,
      productId: gbProd.id,
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      status: 'grouping',
      paymentMethod: 'balance',
      contactEmail: 'wave53-buyer@accthub.local',
    });

    const [expiredSession] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW53EXP',
        siteAgentId: 0,
        productId: gbProd.id,
        specId: '',
        leaderUserId: userId,
        leaderName: 'Wave53Buyer',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 40,
        status: 'expired_refunded',
        expiresAt: '2025-01-01T00:00:00.000Z',
      })
      .returning();
    if (!expiredSession) throw new Error('failed to seed expired session');

    const [member] = await ctx.db
      .insert(groupBuyMembers)
      .values({
        sessionId: expiredSession.id,
        userId,
        orderNo: reentryOrderNo,
        email: 'wave53-buyer@accthub.local',
        paidAmount: 40,
        promoUsedAmount: 0,
        status: 'paid',
      })
      .returning();
    if (!member) throw new Error('failed to seed member');

    const res = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: gbProd,
      specId: '',
      orderNo: reentryOrderNo,
      user: { id: userId, displayName: 'Wave53Buyer', email: 'wave53-buyer@accthub.local' },
      contactEmail: 'wave53-buyer@accthub.local',
      paidAmount: 40,
      promoUsedAmount: 0,
      mode: 'join',
      groupBuyCode: expiredSession.code,
      originUrl: 'https://test.accthub.local',
    });

    expect(res.refundedOnJoinConflict).toBe(true);
    const [updatedOrder] = await ctx.db.select().from(orders).where(eq(orders.orderNo, reentryOrderNo));
    expect(updatedOrder?.status).toBe('refunded');
    const [updatedMember] = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.id, member.id));
    expect(updatedMember?.status).toBe('refunded');
    const [buyerAfter] = await ctx.db.select().from(users).where(eq(users.id, userId));
    expect(Number(buyerAfter?.balance)).toBe(540);
    // 核实幂等钱包退款事件已落库
    const refundEvt = await readWalletEvent(ctx.db, walletEventKey('group-buy-refund', reentryOrderNo));
    expect(Number(refundEvt?.amount)).toBe(40);
  });
});
