import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  coupons,
  groupBuyMembers,
  groupBuySessions,
  orders,
  paymentIntents,
  paymentPlugins,
  productCards,
  products,
  productUpstreamBindings,
  promoTransactions,
  upstreamOrders,
  users,
  walletEvents,
  walletTransactions,
} from '../../worker/db/schema/index';
import { reserveOrderPromoAtomically } from '../../worker/domains/account/affiliate-posting.repo';
import { walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { refundGroupBuyMemberAtomicallyRepo } from '../../worker/domains/commerce/group-buy.repo';
import {
  expiredBalanceOrderGuard,
  postBalanceOrderStock,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { orderDebitKey, postBalanceOrderDebit } from '../../worker/domains/orders/orders.wallet.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { createDb } from '../../worker/infra/db';
import { D1_TEST_SETUP_SECRET, type D1Harness, startD1Harness } from './runtime-harness';

describe('workerd D1 商贸模式并发与恢复门禁', () => {
  let runtime: D1Harness | undefined;

  beforeEach(async () => {
    runtime = await startD1Harness();
  });

  afterEach(async () => {
    await runtime?.harness.close();
    runtime = undefined;
  });

  function getRuntime() {
    if (!runtime) throw new Error('D1 测试运行时未启动');
    return runtime;
  }

  async function initAdminToken() {
    const res = await getRuntime().worker.fetch('/api/setup/initialize', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        setup_secret: D1_TEST_SETUP_SECRET,
        admin_email: 'd1-commerce-admin@example.test',
        admin_password: 'LocalD1AdminPassword123!',
        admin_display_name: '商贸测试管理员',
        brand_name: '商贸并发测试站',
      }),
    });
    const body = (await res.json()) as { token: string };
    expect(res.status, JSON.stringify(body)).toBe(200);
    return body.token;
  }

  async function completePayment(intentNo: string, tradeNo: string, amountMinor: number) {
    const res = await getRuntime().worker.fetch('/__test/complete-payment', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        intentNo,
        originUrl: 'https://shop.example.test',
        receipt: {
          provider: 'epay',
          currency: 'CNY',
          tradeNo,
          amountMinor,
        },
      }),
    });
    expect(res.status).toBe(200);
    return (await res.json()) as { ok: boolean; note?: string };
  }

  it('D1-GB-RACE 两人并发拼团最后1席：仅1人成团发卡，另1人原子退现金+推广金+回滚券且支付单正常 done', async () => {
    const db = createDb(getRuntime().d1);
    const [group] = await db.insert(categoryGroups).values({ slug: 'gb', name: '拼团组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'gb-cat', name: '拼团类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'gb-prod',
        title: '拼团并发测试商品',
        basePrice: 50,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 50 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 30,
        groupBuyHours: 12,
      })
      .returning();
    await db.insert(productCards).values([
      { productId: prod.id, specId: 'std', cardContent: 'GB-RACE-CARD-1', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'GB-RACE-CARD-2', status: 'available' },
    ]);
    await db.insert(coupons).values({
      code: 'GBCOUPON',
      name: '拼团测试券',
      discountType: 'fixed',
      discountValue: 5,
      maxUses: 10,
      usedCount: 0,
      isActive: 1,
    });

    const [u1] = await db
      .insert(users)
      .values({ email: 'gb1@example.test', displayName: '团长', passwordHash: 'x', balance: 0 })
      .returning();
    const [u2] = await db
      .insert(users)
      .values({
        email: 'gb2@example.test',
        displayName: '团员A',
        passwordHash: 'x',
        balance: 0,
        promoBalance: 5,
      })
      .returning();
    const [u3] = await db
      .insert(users)
      .values({
        email: 'gb3@example.test',
        displayName: '团员B',
        passwordHash: 'x',
        balance: 0,
        promoBalance: 5,
      })
      .returning();

    const [session] = await db
      .insert(groupBuySessions)
      .values({
        code: 'GBRACE01',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: u1.id,
        leaderName: '团长',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 30,
        status: 'open',
        expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .returning();

    const o1 = 'AH-GB-LEADER-1';
    const o2 = 'AH-GB-JOIN-2';
    const o3 = 'AH-GB-JOIN-3';
    for (const orderRow of [
      {
        orderNo: o1,
        userId: u1.id,
        contactEmail: u1.email,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 30,
        totalAmount: 30,
        status: 'grouping',
        groupBuySessionId: session.id,
        paymentMethod: 'balance',
      },
      {
        orderNo: o2,
        userId: u2.id,
        contactEmail: u2.email,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 30,
        totalAmount: 25,
        couponCode: 'GBCOUPON',
        couponDiscount: 5,
        status: 'processing',
        paymentMethod: 'epay',
        paymentIntentNo: 'PAY-GB-2',
      },
      {
        orderNo: o3,
        userId: u3.id,
        contactEmail: u3.email,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 30,
        totalAmount: 25,
        couponCode: 'GBCOUPON',
        couponDiscount: 5,
        status: 'processing',
        paymentMethod: 'epay',
        paymentIntentNo: 'PAY-GB-3',
      },
    ]) {
      await db.insert(orders).values(orderRow);
    }
    await db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId: u1.id,
      orderNo: o1,
      email: u1.email,
      paidAmount: 30,
      promoUsedAmount: 0,
      status: 'paid',
    });

    // 预扣两位参团者的 ¥5 推广消费金，各余实付现金 ¥20
    expect(
      await reserveOrderPromoAtomically(db, {
        userId: u2.id,
        maxAmount: 5,
        orderNo: o2,
        note: '拼团A推广金',
      })
    ).toBe(5);
    expect(
      await reserveOrderPromoAtomically(db, {
        userId: u3.id,
        maxAmount: 5,
        orderNo: o3,
        note: '拼团B推广金',
      })
    ).toBe(5);
    await db
      .update(orders)
      .set({ status: 'pending_payment', totalAmount: 20, promoUsedAmount: 5 })
      .where(eq(orders.orderNo, o2));
    await db
      .update(orders)
      .set({ status: 'pending_payment', totalAmount: 20, promoUsedAmount: 5 })
      .where(eq(orders.orderNo, o3));

    const snap = JSON.stringify({
      fulfillment: {
        specId: 'std',
        stockMode: 'cards',
        deliveryType: 'auto',
        upstreamOnly: false,
        mainUnitPrice: 50,
        groupBuyMode: 'join',
        groupBuyCode: 'GBRACE01',
      },
    });
    await db.insert(paymentIntents).values([
      {
        intentNo: 'PAY-GB-2',
        bizType: 'order',
        bizRef: o2,
        userId: u2.id,
        provider: 'epay',
        currency: 'CNY',
        amountCny: 20,
        payAmount: 20,
        status: 'pending',
        fulfillStatus: 'pending',
        payloadJson: snap,
        expiresAt: sql`datetime('now', '+20 minutes')`,
      },
      {
        intentNo: 'PAY-GB-3',
        bizType: 'order',
        bizRef: o3,
        userId: u3.id,
        provider: 'epay',
        currency: 'CNY',
        amountCny: 20,
        payAmount: 20,
        status: 'pending',
        fulfillStatus: 'pending',
        payloadJson: snap,
        expiresAt: sql`datetime('now', '+20 minutes')`,
      },
    ]);

    // 真实并发双人异步回调抢最后 1 席
    const [r2, r3] = await Promise.all([
      completePayment('PAY-GB-2', 'EPAY-RACE-2', 2000),
      completePayment('PAY-GB-3', 'EPAY-RACE-3', 2000),
    ]);
    expect(r2.ok).toBe(true);
    expect(r3.ok).toBe(true);

    // 两笔支付单必须都完成（fulfillStatus === 'done'），不会卡在 failed
    const intentsAfter = await db.select().from(paymentIntents);
    expect(intentsAfter.map((i) => i.fulfillStatus)).toEqual(['done', 'done']);

    // 拼团场次已成团且人数为 2
    const [sessAfter] = await db.select().from(groupBuySessions).where(eq(groupBuySessions.id, session.id));
    expect(sessAfter.status).toBe('completed');
    expect(sessAfter.currentSize).toBe(2);

    const ord2 = (await db.select().from(orders).where(eq(orders.orderNo, o2)))[0];
    const ord3 = (await db.select().from(orders).where(eq(orders.orderNo, o3)))[0];
    const statuses = [ord2.status, ord3.status].sort();
    expect(statuses).toEqual(['delivered', 'refunded']);

    const winnerUserId = ord2.status === 'delivered' ? u2.id : u3.id;
    const loserUserId = ord2.status === 'refunded' ? u2.id : u3.id;

    // 落选者自动全额退回 ¥20 现金余额与 ¥5 推广金，且优惠券只被成功入团者消耗 1 次
    const [winner] = await db.select().from(users).where(eq(users.id, winnerUserId));
    const [loser] = await db.select().from(users).where(eq(users.id, loserUserId));
    expect(winner.balance).toBe(0);
    expect(winner.promoBalance).toBe(0);
    expect(loser.balance).toBe(20);
    expect(loser.promoBalance).toBe(5);

    const [couponAfter] = await db.select().from(coupons).where(eq(coupons.code, 'GBCOUPON'));
    expect(couponAfter.usedCount).toBe(1);

    const loserWalletTxs = await db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, loserUserId));
    expect(loserWalletTxs.map((t) => ({ type: t.type, amount: t.amount }))).toEqual([
      { type: 'refund', amount: 20 },
    ]);
  });

  it('D1-GB-EXPIRY-RESUME expired_refunded 断点续退：仅补退剩余未退成员且不双退已退成员', async () => {
    const adminToken = await initAdminToken();
    const db = createDb(getRuntime().d1);
    const [group] = await db.insert(categoryGroups).values({ slug: 'gbe', name: '拼团超时组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'gbe-cat', name: '拼团超时类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'gbe-prod',
        title: '拼团断点续退商品',
        basePrice: 40,
        groupBuyEnabled: 1,
        groupBuySize: 3,
        groupBuyPrice: 20,
      })
      .returning();

    const [u1] = await db
      .insert(users)
      .values({ email: 'gbe1@example.test', displayName: '成员1', passwordHash: 'x', balance: 20 })
      .returning();
    const [u2] = await db
      .insert(users)
      .values({
        email: 'gbe2@example.test',
        displayName: '成员2',
        passwordHash: 'x',
        balance: 0,
        promoBalance: 8,
      })
      .returning();

    const [session] = await db
      .insert(groupBuySessions)
      .values({
        code: 'GBEXP01',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: u1.id,
        leaderName: '成员1',
        requiredSize: 3,
        currentSize: 2,
        groupPrice: 20,
        status: 'expired_refunded',
        expiresAt: new Date(Date.now() - 600_000).toISOString(),
      })
      .returning();

    const o1 = 'AH-GB-EXP-1';
    const o2 = 'AH-GB-EXP-2';
    await db.insert(orders).values([
      {
        orderNo: o1,
        userId: u1.id,
        contactEmail: u1.email,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 20,
        totalAmount: 20,
        status: 'refunded',
        groupBuySessionId: session.id,
        paymentMethod: 'balance',
      },
      {
        orderNo: o2,
        userId: u2.id,
        contactEmail: u2.email,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 20,
        totalAmount: 20,
        status: 'processing',
        groupBuySessionId: session.id,
        paymentMethod: 'balance',
      },
    ]);
    expect(
      await reserveOrderPromoAtomically(db, {
        userId: u2.id,
        maxAmount: 8,
        orderNo: o2,
        note: '超时团推广金',
      })
    ).toBe(8);
    await db
      .update(orders)
      .set({ status: 'grouping', totalAmount: 12, promoUsedAmount: 8 })
      .where(eq(orders.orderNo, o2));

    await db.insert(groupBuyMembers).values([
      {
        sessionId: session.id,
        userId: u1.id,
        orderNo: o1,
        email: u1.email,
        paidAmount: 20,
        promoUsedAmount: 0,
        status: 'refunded',
      },
      {
        sessionId: session.id,
        userId: u2.id,
        orderNo: o2,
        email: u2.email,
        paidAmount: 12,
        promoUsedAmount: 8,
        status: 'paid',
      },
    ]);

    const res = await getRuntime().worker.fetch('/api/admin/commerce/run-maintenance', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { group_buy: { refundedMembers: number } };
    expect(body.group_buy.refundedMembers).toBe(1);

    // 成员1 余额不变（未双退），成员2 现金 ¥12 + 推广金 ¥8 全额退回
    const [u1After] = await db.select().from(users).where(eq(users.id, u1.id));
    const [u2After] = await db.select().from(users).where(eq(users.id, u2.id));
    expect(u1After.balance).toBe(20);
    expect(u2After.balance).toBe(12);
    expect(u2After.promoBalance).toBe(8);
    expect((await db.select().from(orders).where(eq(orders.orderNo, o2)))[0].status).toBe('refunded');
  });

  it('D1-FLASH-ASYNC-RACE 异步秒杀并发防超卖：仅1笔发卡，另1笔拦截超卖并原子退现金/推广金/券', async () => {
    const db = createDb(getRuntime().d1);
    const [group] = await db.insert(categoryGroups).values({ slug: 'fs', name: '秒杀组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'fs-cat', name: '秒杀类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'fs-prod',
        title: '秒杀并发测试商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        flashSalePrice: 25,
        flashSaleEndAt: new Date(Date.now() + 3_600_000).toISOString(),
        flashSaleLimit: 1,
        flashSaleSold: 0,
      })
      .returning();
    await db.insert(productCards).values([
      { productId: prod.id, specId: 'std', cardContent: 'FS-CARD-1', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'FS-CARD-2', status: 'available' },
    ]);
    await db.insert(coupons).values({
      code: 'FSCOUPON',
      name: '秒杀券',
      discountType: 'fixed',
      discountValue: 5,
      maxUses: 10,
      usedCount: 0,
      isActive: 1,
    });

    const [u1] = await db
      .insert(users)
      .values({ email: 'fs1@example.test', displayName: '秒杀1', passwordHash: 'x', promoBalance: 5 })
      .returning();
    const [u2] = await db
      .insert(users)
      .values({ email: 'fs2@example.test', displayName: '秒杀2', passwordHash: 'x', promoBalance: 5 })
      .returning();

    const o1 = 'AH-FS-ASYNC-1';
    const o2 = 'AH-FS-ASYNC-2';
    await db.insert(orders).values([
      {
        orderNo: o1,
        userId: u1.id,
        contactEmail: u1.email,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 25,
        totalAmount: 20,
        couponCode: 'FSCOUPON',
        couponDiscount: 5,
        status: 'processing',
        paymentMethod: 'epay',
        paymentIntentNo: 'PAY-FS-1',
      },
      {
        orderNo: o2,
        userId: u2.id,
        contactEmail: u2.email,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 25,
        totalAmount: 20,
        couponCode: 'FSCOUPON',
        couponDiscount: 5,
        status: 'processing',
        paymentMethod: 'epay',
        paymentIntentNo: 'PAY-FS-2',
      },
    ]);
    await reserveOrderPromoAtomically(db, { userId: u1.id, maxAmount: 5, orderNo: o1, note: '秒杀1推广' });
    await reserveOrderPromoAtomically(db, { userId: u2.id, maxAmount: 5, orderNo: o2, note: '秒杀2推广' });
    await db
      .update(orders)
      .set({ status: 'pending_payment', totalAmount: 15, promoUsedAmount: 5 })
      .where(eq(orders.orderNo, o1));
    await db
      .update(orders)
      .set({ status: 'pending_payment', totalAmount: 15, promoUsedAmount: 5 })
      .where(eq(orders.orderNo, o2));

    const snap = JSON.stringify({
      fulfillment: {
        specId: 'std',
        stockMode: 'cards',
        deliveryType: 'auto',
        upstreamOnly: false,
        mainUnitPrice: 100,
        isFlashSale: true,
      },
    });
    await db.insert(paymentIntents).values([
      {
        intentNo: 'PAY-FS-1',
        bizType: 'order',
        bizRef: o1,
        userId: u1.id,
        provider: 'epay',
        currency: 'CNY',
        amountCny: 15,
        payAmount: 15,
        status: 'pending',
        fulfillStatus: 'pending',
        payloadJson: snap,
        expiresAt: sql`datetime('now', '+20 minutes')`,
      },
      {
        intentNo: 'PAY-FS-2',
        bizType: 'order',
        bizRef: o2,
        userId: u2.id,
        provider: 'epay',
        currency: 'CNY',
        amountCny: 15,
        payAmount: 15,
        status: 'pending',
        fulfillStatus: 'pending',
        payloadJson: snap,
        expiresAt: sql`datetime('now', '+20 minutes')`,
      },
    ]);

    const [c1, c2] = await Promise.all([
      completePayment('PAY-FS-1', 'EPAY-FS-1', 1500),
      completePayment('PAY-FS-2', 'EPAY-FS-2', 1500),
    ]);
    expect(c1.ok).toBe(true);
    expect(c2.ok).toBe(true);

    const [prodAfter] = await db.select().from(products).where(eq(products.id, prod.id));
    expect(prodAfter.flashSaleSold).toBe(1);

    const ord1 = (await db.select().from(orders).where(eq(orders.orderNo, o1)))[0];
    const ord2 = (await db.select().from(orders).where(eq(orders.orderNo, o2)))[0];
    expect([ord1.status, ord2.status].sort()).toEqual(['delivered', 'refunded']);

    const refundedUid = ord1.status === 'refunded' ? u1.id : u2.id;
    const [refundedUser] = await db.select().from(users).where(eq(users.id, refundedUid));
    expect(refundedUser.balance).toBe(15);
    expect(refundedUser.promoBalance).toBe(5);

    const [couponAfter] = await db.select().from(coupons).where(eq(coupons.code, 'FSCOUPON'));
    expect(couponAfter.usedCount).toBe(1);
  });

  it('D1-LOOP-CARD-RECOVER 循环卡密余额中断恢复 + 异步 alreadyClaimed 断点重入不抛错不双扣', async () => {
    const db = createDb(getRuntime().d1);
    const [group] = await db.insert(categoryGroups).values({ slug: 'loop', name: '循环组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'loop-cat', name: '循环类' })
      .returning();

    const [loopProd] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'loop-prod',
        title: '循环卡密商品',
        basePrice: 10,
        stockMode: 'cards',
        allowCardSelection: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 10 }]),
      })
      .returning();
    await db.insert(productCards).values({
      productId: loopProd.id,
      specId: 'std',
      cardContent: 'LOOP-SECRET-888',
      isLoop: 1,
      publicLabel: 'SVIP线路',
      status: 'available',
    });

    const [seatProd] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'seat-prod',
        title: '拼车席位商品',
        basePrice: 12,
        stockMode: 'seats',
        seatTotal: 5,
        seatUsed: 1,
        salesCount: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '席位', price: 12 }]),
      })
      .returning();

    const [manualProd] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'manual-prod',
        title: '人工代充商品',
        basePrice: 15,
        stockMode: 'manual',
        deliveryType: 'manual',
        manualStock: 9,
        salesCount: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '代充', price: 15 }]),
      })
      .returning();

    const [buyer] = await db
      .insert(users)
      .values({ email: 'loop@example.test', displayName: '循环买家', passwordHash: 'x', balance: 50 })
      .returning();

    // 1. 余额支付循环卡密中断恢复
    const balLoopOrder = 'AH-BAL-LOOP-1';
    await db.insert(orders).values({
      orderNo: balLoopOrder,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: loopProd.id,
      productTitle: loopProd.title,
      specId: 'std',
      quantity: 2,
      unitPrice: 10,
      totalAmount: 20,
      status: 'processing',
      paymentMethod: 'balance',
    });
    expect(
      await postBalanceOrderDebit(db, {
        userId: buyer.id,
        orderNo: balLoopOrder,
        amount: 20,
        note: '循环卡扣款',
      })
    ).toBe(true);
    await db
      .update(walletEvents)
      .set({ createdAt: '2000-01-01 00:00:00' })
      .where(eq(walletEvents.eventKey, orderDebitKey(balLoopOrder)));
    expect(
      await postBalanceOrderStock(db, balLoopOrder, {
        productId: loopProd.id,
        quantity: 2,
        mode: 'cards',
        guard: expiredBalanceOrderGuard(db, balLoopOrder),
      })
    ).toBe(2);

    const recBal = await getRuntime().worker.fetch('/__test/recover-balance-orders');
    expect(recBal.status).toBe(204);
    expect((await db.select().from(orders).where(eq(orders.orderNo, balLoopOrder)))[0].status).toBe(
      'delivered'
    );
    expect((await db.select().from(products).where(eq(products.id, loopProd.id)))[0].salesCount).toBe(2);

    // 2. 异步支付 alreadyClaimed 下（seats / manual / 循环卡密）断点重入不抛错不双扣
    const asyncCases = [
      {
        orderNo: 'AH-REENTER-SEATS',
        intentNo: 'PAY-REENTER-SEATS',
        prodId: seatProd.id,
        stockMode: 'seats',
        deliveryType: 'auto',
        amount: 12,
        fulfillLocalStock: 1,
        expectedOrderStatus: 'delivered',
      },
      {
        orderNo: 'AH-REENTER-MANUAL',
        intentNo: 'PAY-REENTER-MANUAL',
        prodId: manualProd.id,
        stockMode: 'manual',
        deliveryType: 'manual',
        amount: 15,
        fulfillLocalStock: 1,
        expectedOrderStatus: 'paid',
      },
      {
        orderNo: 'AH-REENTER-LOOP',
        intentNo: 'PAY-REENTER-LOOP',
        prodId: loopProd.id,
        stockMode: 'cards',
        deliveryType: 'auto',
        amount: 10,
        fulfillLocalStock: 1,
        expectedOrderStatus: 'delivered',
      },
    ];

    for (const c of asyncCases) {
      await db.insert(orders).values({
        orderNo: c.orderNo,
        userId: buyer.id,
        contactEmail: buyer.email,
        productId: c.prodId,
        productTitle: '重入测试',
        specId: 'std',
        quantity: 1,
        unitPrice: c.amount,
        totalAmount: c.amount,
        status: 'processing',
        paymentMethod: 'epay',
        paymentIntentNo: c.intentNo,
      });
      await db.insert(paymentIntents).values({
        intentNo: c.intentNo,
        bizType: 'order',
        bizRef: c.orderNo,
        userId: buyer.id,
        provider: 'epay',
        currency: 'CNY',
        amountCny: c.amount,
        payAmount: c.amount,
        status: 'paid',
        fulfillStatus: 'failed',
        payloadJson: JSON.stringify({
          fulfill_local_stock: c.fulfillLocalStock,
          fulfillment: {
            specId: 'std',
            stockMode: c.stockMode,
            deliveryType: c.deliveryType,
            upstreamOnly: false,
            mainUnitPrice: c.amount,
          },
        }),
        expiresAt: sql`datetime('now', '+20 minutes')`,
      });

      const rec = await getRuntime().worker.fetch('/__test/recover-payment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ intentNo: c.intentNo }),
      });
      expect(rec.status).toBe(200);
      expect(await rec.json()).toBe(true);
      expect((await db.select().from(orders).where(eq(orders.orderNo, c.orderNo)))[0].status).toBe(
        c.expectedOrderStatus
      );
    }

    // 验证 seats 与 manual 销量/库存均未被重入双扣
    expect((await db.select().from(products).where(eq(products.id, seatProd.id)))[0]).toMatchObject({
      seatUsed: 1,
      salesCount: 1,
    });
    expect((await db.select().from(products).where(eq(products.id, manualProd.id)))[0]).toMatchObject({
      manualStock: 9,
      salesCount: 1,
    });
  });

  it('D1-PROMO-FULL-RECOVER 全额推广金即时单崩溃超时自动退还推广消费金', async () => {
    const db = createDb(getRuntime().d1);
    const [group] = await db.insert(categoryGroups).values({ slug: 'pf', name: '推广全额组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'pf-cat', name: '推广全额类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({ categoryId: cat.id, slug: 'pf-prod', title: '全额推广单商品', basePrice: 15 })
      .returning();
    const [buyer] = await db
      .insert(users)
      .values({
        email: 'promo-full@example.test',
        displayName: '全额推广买家',
        passwordHash: 'x',
        balance: 0,
        promoBalance: 15,
      })
      .returning();

    const orderNo = 'AH-PROMO-FULL-CRASH';
    await db.insert(orders).values({
      orderNo,
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      quantity: 1,
      unitPrice: 15,
      totalAmount: 15,
      status: 'processing',
      paymentMethod: 'promo_balance',
    });
    expect(
      await reserveOrderPromoAtomically(db, {
        userId: buyer.id,
        maxAmount: 15,
        orderNo,
        note: '全额推广抵扣',
      })
    ).toBe(15);

    // 模拟 10 分钟前崩溃遗留
    await db
      .update(walletEvents)
      .set({ createdAt: '2000-01-01 00:00:00' })
      .where(eq(walletEvents.eventKey, walletEventKey('promo-spend', orderNo, buyer.id)));

    const rec = await getRuntime().worker.fetch('/__test/recover-balance-orders');
    expect(rec.status).toBe(204);

    const [ordAfter] = await db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ordAfter.status).toBe('refunded');

    const [buyerAfter] = await db.select().from(users).where(eq(users.id, buyer.id));
    expect(buyerAfter.promoBalance).toBe(15);

    const promoLogs = await db.select().from(promoTransactions).where(eq(promoTransactions.userId, buyer.id));
    expect(promoLogs.map((p) => p.amount)).toEqual([-15, 15]);
  });

  it('D1-GB-COUPON-EPAY-TIMEOUT Challenge 1：异步 epay 拼团用限量券超时自动退余额并幂等回滚券与 $.fulfill_coupon_id', async () => {
    const adminToken = await initAdminToken();
    const db = createDb(getRuntime().d1);

    await db
      .insert(paymentPlugins)
      .values({
        id: 'epay',
        name: '易支付测试',
        description: '测试网关',
        enabled: 1,
        configJson: JSON.stringify({
          api_url: 'https://epay.example.test',
          pid: '10001',
          key: 'test_epay_key_123',
          pay_type: 'alipay',
        }),
      })
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: {
          enabled: 1,
          configJson: JSON.stringify({
            api_url: 'https://epay.example.test',
            pid: '10001',
            key: 'test_epay_key_123',
            pay_type: 'alipay',
          }),
        },
      });

    const [group] = await db.insert(categoryGroups).values({ slug: 'c1e', name: 'C1异步组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'c1e-cat', name: 'C1异步类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'c1e-prod',
        title: '异步拼团用券商品',
        basePrice: 50,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 50 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 30,
        groupBuyHours: 12,
      })
      .returning();
    await db.insert(productCards).values([
      { productId: prod.id, specId: 'std', cardContent: 'C1-EPAY-1', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'C1-EPAY-2', status: 'available' },
    ]);
    await db.insert(coupons).values({
      ownerAgentId: 0,
      code: 'EPAYGB1',
      name: '异步拼团限量券',
      discountType: 'fixed',
      discountValue: 5,
      maxUses: 1,
      usedCount: 0,
      isActive: 1,
    });

    const reg = await getRuntime().worker.fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'c1-epay@example.test', password: 'Password123!' }),
    });
    expect(reg.status).toBe(200);
    const { token, user: buyer } = (await reg.json()) as { token: string; user: { id: number } };

    const orderRes = await getRuntime().worker.fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'c1-epay@example.test',
        payment_method: 'epay',
        coupon_code: 'EPAYGB1',
        group_buy_mode: 'start',
      }),
    });
    expect(orderRes.status).toBe(200);
    const orderBody = (await orderRes.json()) as {
      order: { order_no: string };
      payment_intent: { intent_no: string };
    };

    const payRes = await completePayment(orderBody.payment_intent.intent_no, 'EPAY-C1-TRADE-1', 2500);
    expect(payRes.ok).toBe(true);

    // 确认已核销优惠券且 $.fulfill_coupon_id 已写入支付单
    const [cpnBefore] = await db.select().from(coupons).where(eq(coupons.code, 'EPAYGB1'));
    expect(cpnBefore.usedCount).toBe(1);
    const [intentBefore] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, orderBody.payment_intent.intent_no));
    expect(JSON.parse(intentBefore.payloadJson).fulfill_coupon_id).toBe(cpnBefore.id);

    // 将拼团置为过期并执行定时巡检维护
    await db.update(groupBuySessions).set({ expiresAt: new Date(Date.now() - 600_000).toISOString() });

    const m1 = await getRuntime().worker.fetch('/api/admin/commerce/run-maintenance', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(m1.status).toBe(200);
    const m1Body = (await m1.json()) as { group_buy: { refundedMembers: number } };
    expect(m1Body.group_buy.refundedMembers).toBe(1);

    const [buyerAfter] = await db.select().from(users).where(eq(users.id, buyer.id));
    expect(buyerAfter.balance).toBe(25);
    const [cpnAfter] = await db.select().from(coupons).where(eq(coupons.code, 'EPAYGB1'));
    expect(cpnAfter.usedCount).toBe(0);
    const [intentAfter] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, orderBody.payment_intent.intent_no));
    expect(JSON.parse(intentAfter.payloadJson).fulfill_coupon_id).toBeUndefined();

    // 幂等重跑巡检不会重复扣减或双退
    const m2 = await getRuntime().worker.fetch('/api/admin/commerce/run-maintenance', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(m2.status).toBe(200);
    const m2Body = (await m2.json()) as { group_buy: { refundedMembers: number } };
    expect(m2Body.group_buy.refundedMembers).toBe(0);
    expect((await db.select().from(coupons).where(eq(coupons.code, 'EPAYGB1')))[0].usedCount).toBe(0);
    expect((await db.select().from(users).where(eq(users.id, buyer.id)))[0].balance).toBe(25);
  });

  it('D1-GB-COUPON-PROMO-AND-LEGACY Challenge 1：全额推广金与历史无事件非余额单拼团用券超时均精确回滚', async () => {
    const adminToken = await initAdminToken();
    const db = createDb(getRuntime().d1);

    const [group] = await db.insert(categoryGroups).values({ slug: 'c1p', name: 'C1推广组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'c1p-cat', name: 'C1推广类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'c1p-prod',
        title: '全额推广拼团商品',
        basePrice: 50,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 50 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 30,
        groupBuyHours: 12,
      })
      .returning();
    await db.insert(productCards).values([
      { productId: prod.id, specId: 'std', cardContent: 'C1-PROMO-1', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'C1-PROMO-2', status: 'available' },
    ]);
    await db.insert(coupons).values([
      {
        ownerAgentId: 0,
        code: 'PROMOGB1',
        name: '全额推广拼团券',
        discountType: 'fixed',
        discountValue: 5,
        maxUses: 1,
        usedCount: 0,
        isActive: 1,
      },
      {
        ownerAgentId: 0,
        code: 'LEGACYGB1',
        name: '历史无事件非余额拼团券',
        discountType: 'fixed',
        discountValue: 5,
        maxUses: 1,
        usedCount: 1,
        isActive: 1,
      },
    ]);

    // 1) 全额推广金走真实 /api/orders 下单开团
    const reg = await getRuntime().worker.fetch('/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'c1-promo@example.test', password: 'Password123!' }),
    });
    const { token, user: promoUser } = (await reg.json()) as { token: string; user: { id: number } };
    await db.update(users).set({ promoBalance: 25, balance: 0 }).where(eq(users.id, promoUser.id));

    const orderRes = await getRuntime().worker.fetch('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'c1-promo@example.test',
        payment_method: 'balance',
        use_promo_balance: true,
        coupon_code: 'PROMOGB1',
        group_buy_mode: 'start',
      }),
    });
    expect(orderRes.status).toBe(200);
    expect((await db.select().from(coupons).where(eq(coupons.code, 'PROMOGB1')))[0].usedCount).toBe(1);

    // 2) 历史存量无事件凭证的 demo_instant 非余额单
    const [legacyUser] = await db
      .insert(users)
      .values({ email: 'c1-legacy@example.test', displayName: '历史买家', passwordHash: 'x', balance: 0 })
      .returning();
    const [legacySession] = await db
      .insert(groupBuySessions)
      .values({
        code: 'GBLEGACY1',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'std',
        leaderUserId: legacyUser.id,
        leaderName: '历史买家',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 30,
        status: 'open',
        expiresAt: new Date(Date.now() - 600_000).toISOString(),
      })
      .returning();
    await db.insert(orders).values({
      orderNo: 'AH-LEGACY-GB-1',
      userId: legacyUser.id,
      contactEmail: legacyUser.email,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 30,
      totalAmount: 25,
      couponCode: 'LEGACYGB1',
      couponDiscount: 5,
      status: 'grouping',
      groupBuySessionId: legacySession.id,
      paymentMethod: 'demo_instant',
    });
    await db.insert(groupBuyMembers).values({
      sessionId: legacySession.id,
      userId: legacyUser.id,
      orderNo: 'AH-LEGACY-GB-1',
      email: legacyUser.email,
      paidAmount: 25,
      promoUsedAmount: 0,
      status: 'paid',
    });

    // 统一置过期并运行巡检
    await db.update(groupBuySessions).set({ expiresAt: new Date(Date.now() - 600_000).toISOString() });

    const maint = await getRuntime().worker.fetch('/api/admin/commerce/run-maintenance', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(maint.status).toBe(200);
    const maintBody = (await maint.json()) as { group_buy: { refundedMembers: number } };
    expect(maintBody.group_buy.refundedMembers).toBe(2);

    expect((await db.select().from(users).where(eq(users.id, promoUser.id)))[0].promoBalance).toBe(25);
    expect((await db.select().from(users).where(eq(users.id, legacyUser.id)))[0].balance).toBe(25);
    expect((await db.select().from(coupons).where(eq(coupons.code, 'PROMOGB1')))[0].usedCount).toBe(0);
    expect((await db.select().from(coupons).where(eq(coupons.code, 'LEGACYGB1')))[0].usedCount).toBe(0);
  });

  it('D1-GB-COUPON-TENANT-ISOLATION Challenge 1：分站同名券隔离不串扣主站 & 已移除 $.fulfill_coupon_id 绝不二次减扣', async () => {
    const adminToken = await initAdminToken();
    const db = createDb(getRuntime().d1);

    const [group] = await db.insert(categoryGroups).values({ slug: 'c1iso', name: 'C1隔离组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'c1iso-cat', name: 'C1隔离类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'c1iso-prod',
        title: '分站同名券隔离测试品',
        basePrice: 40,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 25,
      })
      .returning();

    const [agentUser] = await db
      .insert(users)
      .values({ email: 'c1-iso-agent@example.test', displayName: '分站长', passwordHash: 'x', role: 'agent' })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        userId: agentUser.id,
        slug: 'c1-iso-shop',
        brandName: '隔离分站',
        apiKey: 'c1-iso-key',
        status: 'active',
      })
      .returning();
    const [buyer] = await db
      .insert(users)
      .values({ email: 'c1-iso-buyer@example.test', displayName: '分站买家', passwordHash: 'x', balance: 0 })
      .returning();

    // 主站与分站同时存在同名券 GBSAVE，usedCount 均为 1
    const [mainCpn] = await db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'GBSAVE',
        name: '主站同名券',
        discountType: 'fixed',
        discountValue: 5,
        maxUses: 1,
        usedCount: 1,
        isActive: 1,
      })
      .returning();
    const [tenantCpn] = await db
      .insert(coupons)
      .values({
        ownerAgentId: agent.id,
        code: 'GBSAVE',
        name: '分站同名券',
        discountType: 'fixed',
        discountValue: 5,
        maxUses: 1,
        usedCount: 1,
        isActive: 1,
      })
      .returning();

    const [session] = await db
      .insert(groupBuySessions)
      .values({
        code: 'GBISO01',
        siteAgentId: agent.id,
        productId: prod.id,
        specId: 'default',
        leaderUserId: buyer.id,
        leaderName: '分站买家',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 25,
        status: 'open',
        expiresAt: new Date(Date.now() - 600_000).toISOString(),
      })
      .returning();
    await db.insert(orders).values({
      orderNo: 'AH-GB-ISO-1',
      userId: buyer.id,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail: buyer.email,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      quantity: 1,
      unitPrice: 25,
      totalAmount: 20,
      couponCode: 'GBSAVE',
      couponDiscount: 5,
      status: 'grouping',
      groupBuySessionId: session.id,
      paymentMethod: 'promo_balance',
    });
    await db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId: buyer.id,
      orderNo: 'AH-GB-ISO-1',
      email: buyer.email,
      paidAmount: 20,
      promoUsedAmount: 0,
      status: 'paid',
    });

    const maint = await getRuntime().worker.fetch('/api/admin/commerce/run-maintenance', {
      method: 'POST',
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    expect(maint.status).toBe(200);

    // 分站券回滚为 0，主站同名券保持 1 不动
    expect((await db.select().from(coupons).where(eq(coupons.id, tenantCpn.id)))[0].usedCount).toBe(0);
    expect((await db.select().from(coupons).where(eq(coupons.id, mainCpn.id)))[0].usedCount).toBe(1);

    // 参团前已移除 $.fulfill_coupon_id 的支付单：即使 SHAREDCPN 当前被他单占用 usedCount=1，也不二次减扣
    const [sharedCpn] = await db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'SHAREDCPN',
        name: '已占用测试券',
        discountType: 'fixed',
        discountValue: 5,
        maxUses: 1,
        usedCount: 1,
        isActive: 1,
      })
      .returning();
    await db.insert(paymentIntents).values({
      intentNo: 'PAY-NO-COUPON-KEY',
      bizType: 'order',
      bizRef: 'AH-GB-NO-DOUBLE-1',
      userId: buyer.id,
      provider: 'epay',
      currency: 'CNY',
      amountCny: 20,
      payAmount: 20,
      status: 'paid',
      fulfillStatus: 'done',
      payloadJson: JSON.stringify({ fulfillment: { specId: 'default' } }),
      expiresAt: sql`datetime('now', '+20 minutes')`,
    });
    await db.insert(orders).values({
      orderNo: 'AH-GB-NO-DOUBLE-1',
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      quantity: 1,
      unitPrice: 25,
      totalAmount: 20,
      couponCode: 'SHAREDCPN',
      couponDiscount: 5,
      status: 'grouping',
      paymentMethod: 'epay',
      paymentIntentNo: 'PAY-NO-COUPON-KEY',
    });

    const resNoDouble = await refundGroupBuyMemberAtomicallyRepo(db, {
      orderNo: 'AH-GB-NO-DOUBLE-1',
      userId: buyer.id,
      cashAmount: 20,
      promoAmount: 0,
      couponRollback: { kind: 'auto' },
      note: '已移除 $.fulfill_coupon_id 防二扣测试',
    });
    expect(resNoDouble.applied).toBe(true);
    expect((await db.select().from(coupons).where(eq(coupons.id, sharedCpn.id)))[0].usedCount).toBe(1);
  });

  it('D1-GB-CHALLENGE3-GUARD Challenge 3：异步回调拦截主站商品经 tenant_direct_collect 参团，隔离平台余额、退推广金/券且零漏扣底价', async () => {
    const db = createDb(getRuntime().d1);
    const [group] = await db.insert(categoryGroups).values({ slug: 'c3g', name: 'C3守卫组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'c3g-cat', name: 'C3守卫类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'c3g-prod',
        title: '主站直收拼团拦截品',
        basePrice: 60,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 60 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 35,
      })
      .returning();
    await db.insert(productCards).values({
      ownerAgentId: 0,
      productId: prod.id,
      specId: 'std',
      cardContent: 'C3-MAIN-CARD-1',
      status: 'available',
    });
    const [cpn] = await db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'C3GUARD',
        name: '守卫券',
        discountType: 'fixed',
        discountValue: 5,
        maxUses: 1,
        usedCount: 0,
        isActive: 1,
      })
      .returning();

    const [tier] = await db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'c3_t', name: 'C3代理', levelRank: 1, discountRate: 0.7 })
      .returning();
    const [agentUser] = await db
      .insert(users)
      .values({ email: 'c3-agent@example.test', displayName: '站长', passwordHash: 'x', balance: 500 })
      .returning();
    const [agent] = await db
      .insert(agents)
      .values({
        userId: agentUser.id,
        tierId: tier.id,
        slug: 'c3-shop',
        brandName: 'C3分站',
        apiKey: 'c3-key',
        status: 'active',
      })
      .returning();
    const [buyer] = await db
      .insert(users)
      .values({
        email: 'c3-buyer@example.test',
        displayName: 'C3买家',
        passwordHash: 'x',
        balance: 0,
        promoBalance: 5,
      })
      .returning();

    const orderNo = 'AH-C3-DIRECT-GB-1';
    const intentNo = 'PAY-C3-DIRECT-GB-1';
    await db.insert(orders).values({
      orderNo,
      userId: buyer.id,
      agentId: agent.id,
      tenantSlug: agent.slug,
      contactEmail: buyer.email,
      productId: prod.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: prod.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 35,
      totalAmount: 30,
      couponCode: 'C3GUARD',
      couponDiscount: 5,
      status: 'processing',
      paymentMethod: 'epay',
      paymentIntentNo: intentNo,
    });
    expect(
      await reserveOrderPromoAtomically(db, {
        userId: buyer.id,
        maxAmount: 5,
        orderNo,
        note: 'C3测试推广金',
      })
    ).toBe(5);
    await db
      .update(orders)
      .set({ status: 'pending_payment', totalAmount: 25, promoUsedAmount: 5 })
      .where(eq(orders.orderNo, orderNo));

    await db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: orderNo,
      userId: buyer.id,
      siteAgentId: agent.id,
      paymentOwnerAgentId: agent.id,
      settlementMode: 'tenant_direct_collect',
      provider: 'epay',
      currency: 'CNY',
      amountCny: 25,
      payAmount: 25,
      status: 'pending',
      fulfillStatus: 'pending',
      payloadJson: JSON.stringify({
        fulfillment: {
          specId: 'std',
          stockMode: 'cards',
          deliveryType: 'auto',
          upstreamOnly: false,
          mainUnitPrice: 60,
          groupBuyMode: 'start',
        },
      }),
      expiresAt: sql`datetime('now', '+20 minutes')`,
    });

    const payRes = await completePayment(intentNo, 'EPAY-C3-GUARD-1', 2500);
    expect(payRes.ok).toBe(true);

    const [intentAfter] = await db.select().from(paymentIntents).where(eq(paymentIntents.intentNo, intentNo));
    expect(intentAfter.fulfillStatus).toBe('done');

    const [ordAfter] = await db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(ordAfter.status).toBe('fulfillment_failed');

    // 直收资金未入平台主账本：严禁凭空铸造平台钱包余额，推广金原路退回，优惠券回滚，拼团场次零新增，卡密未发出，站长余额不变
    const [buyerAfter] = await db.select().from(users).where(eq(users.id, buyer.id));
    expect(buyerAfter.balance).toBe(0);
    expect(buyerAfter.promoBalance).toBe(5);
    expect((await db.select().from(coupons).where(eq(coupons.id, cpn.id)))[0].usedCount).toBe(0);
    expect(await db.select().from(groupBuySessions)).toHaveLength(0);
    expect((await db.select().from(productCards).where(eq(productCards.productId, prod.id)))[0].status).toBe(
      'available'
    );
    expect((await db.select().from(users).where(eq(users.id, agentUser.id)))[0].balance).toBe(500);
  });

  it('D1-GB-UPSTREAM-COMMISSION Challenge 4：分站拼团走上游异步出卡(balance & epay + 上级代理 + 优惠券)按拼团价精确结算分润', async () => {
    const adminToken = await initAdminToken();
    const db = createDb(getRuntime().d1);

    await db
      .insert(paymentPlugins)
      .values({
        id: 'epay',
        name: '易支付测试',
        description: '测试网关',
        enabled: 1,
        configJson: JSON.stringify({
          api_url: 'https://epay.example.test',
          pid: '10001',
          key: 'test_epay_key_123',
          pay_type: 'alipay',
        }),
      })
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: {
          enabled: 1,
          configJson: JSON.stringify({
            api_url: 'https://epay.example.test',
            pid: '10001',
            key: 'test_epay_key_123',
            pay_type: 'alipay',
          }),
        },
      });

    const [group] = await db.insert(categoryGroups).values({ slug: 'c4gb', name: 'C4拼团组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'c4gb-cat', name: 'C4拼团类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'c4gb-prod',
        title: '主站异步拼团商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 50,
        groupBuyHours: 12,
      })
      .returning();

    const whSecret = 'c4_up_wh_secret';
    const upCreateRes = await getRuntime().worker.fetch('/api/admin/upstreams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'C4异步上游源',
        adapter_type: 'generic_json',
        base_url: 'https://supplier-async.example.test',
        order_url: 'https://supplier-async.example.test/api/order',
        webhook_secret: whSecret,
      }),
    });
    expect(upCreateRes.status).toBe(200);
    const upSrc = (await upCreateRes.json()) as { id: number };
    await db.insert(productUpstreamBindings).values({
      productId: prod.id,
      specId: 'std',
      sourceId: upSrc.id,
      upstreamItemId: 'C4-UP-ITEM',
      fulfillmentMode: 'upstream_only',
      routingStrategy: 'priority',
      priority: 1,
      cachedCost: 25,
      cachedStock: 20,
      isEnabled: 1,
    });

    const [tParent] = await db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'c4_t1', name: 'C4总代', levelRank: 2, discountRate: 0.6 })
      .returning();
    const [tSeller] = await db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'c4_t2', name: 'C4分站', levelRank: 1, discountRate: 0.8 })
      .returning();

    // 1. 独立 0.8 折分站（无上级代理）：覆盖 balance & epay 双渠道，期望单笔 commissionAmount === 10，站长累计入账 20
    const [soloUser] = await db
      .insert(users)
      .values({
        email: 'c4-solo@example.test',
        displayName: 'C4独立站长',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [soloAgent] = await db
      .insert(agents)
      .values({
        userId: soloUser.id,
        tierId: tSeller.id,
        slug: 'c4-solo-shop',
        brandName: 'C4独立分站',
        apiKey: 'c4-solo-key',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    const registerBuyer = async (tenantSlug: string, email: string, balance: number) => {
      const reg = await getRuntime().worker.fetch(`http://${tenantSlug}.localhost/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'Password123!' }),
      });
      expect(reg.status).toBe(200);
      const data = (await reg.json()) as { token: string; user: { id: number } };
      if (balance > 0) {
        await db.update(users).set({ balance }).where(eq(users.id, data.user.id));
      }
      return data;
    };

    const soloB1 = await registerBuyer(soloAgent.slug, 'c4-sb1@example.test', 100);
    const soloB2 = await registerBuyer(soloAgent.slug, 'c4-sb2@example.test', 0);

    // 买家1 走 balance 在独立分站开团
    const sStartRes = await getRuntime().worker.fetch(`http://${soloAgent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${soloB1.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'c4-sb1@example.test',
        payment_method: 'balance',
        group_buy_mode: 'start',
      }),
    });
    expect(sStartRes.status).toBe(200);
    const sStartBody = (await sStartRes.json()) as {
      order: { order_no: string; group_buy_session: { code: string } };
    };
    const soloCode = sStartBody.order.group_buy_session.code;

    // 买家2 走 epay 在独立分站参团，校验支付快照 mainUnitPrice === 50
    const sJoinRes = await getRuntime().worker.fetch(`http://${soloAgent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${soloB2.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'c4-sb2@example.test',
        payment_method: 'epay',
        group_buy_mode: 'join',
        group_buy_code: soloCode,
      }),
    });
    expect(sJoinRes.status).toBe(200);
    const sJoinBody = (await sJoinRes.json()) as {
      order: { order_no: string };
      payment_intent: { intent_no: string };
    };
    const [soloIntent] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, sJoinBody.payment_intent.intent_no));
    expect(JSON.parse(soloIntent.payloadJson).fulfillment.mainUnitPrice).toBe(50);

    const soloPay = await completePayment(sJoinBody.payment_intent.intent_no, 'EPAY-C4-SOLO', 5000);
    expect(soloPay.ok).toBe(true);

    // 成团后两笔订单进入 upstream_pending，延迟分润尚未派发
    const [sOrd1Pre] = await db.select().from(orders).where(eq(orders.orderNo, sStartBody.order.order_no));
    const [sOrd2Pre] = await db.select().from(orders).where(eq(orders.orderNo, sJoinBody.order.order_no));
    expect(sOrd1Pre.status).toBe('upstream_pending');
    expect(sOrd2Pre.status).toBe('upstream_pending');
    expect(sOrd1Pre.commissionAmount).toBe(0);
    expect(sOrd2Pre.commissionAmount).toBe(0);

    // 触发上游异步 Webhook 验签回调出卡交付
    const sendUpstreamWebhook = async (localOrderNo: string, card: string) => {
      const [upOrder] = await db
        .select()
        .from(upstreamOrders)
        .where(eq(upstreamOrders.localOrderNo, localOrderNo));
      expect(upOrder).toBeDefined();
      const payload: Record<string, unknown> = {
        out_trade_no: upOrder.idempotencyOutTradeNo,
        trade_no: upOrder.upstreamOrderNo || `UP-${localOrderNo}`,
        status: 'succeeded',
        cards: [card],
        cost: 25,
      };
      payload.sign = await signUpstreamParams('hmac_sha256', payload, whSecret);
      const whRes = await getRuntime().worker.fetch(`/api/webhooks/upstream/${upSrc.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(whRes.status).toBe(200);
    };

    await sendUpstreamWebhook(sStartBody.order.order_no, 'C4-CARD-SOLO-BAL');
    await sendUpstreamWebhook(sJoinBody.order.order_no, 'C4-CARD-SOLO-EPAY');

    const [sOrd1After] = await db.select().from(orders).where(eq(orders.orderNo, sStartBody.order.order_no));
    const [sOrd2After] = await db.select().from(orders).where(eq(orders.orderNo, sJoinBody.order.order_no));
    expect(sOrd1After.status).toBe('delivered');
    expect(sOrd2After.status).toBe('delivered');
    expect(sOrd1After.commissionAmount).toBe(10);
    expect(sOrd2After.commissionAmount).toBe(10);
    expect((await db.select().from(users).where(eq(users.id, soloUser.id)))[0].balance).toBe(20);

    // 2. 存在上级代理（L1 0.6 折 -> L2 0.8 折）+ 分站 4 元优惠券：验证分润基数仍按拼团价 50 计算且全链守恒
    const [l1User] = await db
      .insert(users)
      .values({
        email: 'c4-l1@example.test',
        displayName: 'C4总代',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l1Agent] = await db
      .insert(agents)
      .values({
        userId: l1User.id,
        tierId: tParent.id,
        slug: 'c4-l1-shop',
        brandName: 'C4总代站',
        apiKey: 'c4-l1-key',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();
    const [l2User] = await db
      .insert(users)
      .values({
        email: 'c4-l2@example.test',
        displayName: 'C4子站',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l2Agent] = await db
      .insert(agents)
      .values({
        userId: l2User.id,
        tierId: tSeller.id,
        parentAgentId: l1Agent.id,
        ancestorPath: `/${l1Agent.id}/`,
        slug: 'c4-l2-shop',
        brandName: 'C4子分站',
        apiKey: 'c4-l2-key',
        status: 'active',
      })
      .returning();
    await db.insert(coupons).values({
      ownerAgentId: l2Agent.id,
      code: 'C4GBSAVE4',
      name: 'C4分站拼团4元券',
      discountType: 'fixed',
      discountValue: 4,
      maxUses: 10,
      usedCount: 0,
      isActive: 1,
    });

    const chainB1 = await registerBuyer(l2Agent.slug, 'c4-cb1@example.test', 100);
    const chainB2 = await registerBuyer(l2Agent.slug, 'c4-cb2@example.test', 0);

    // 买家1 在 L2 使用 balance 无券开团（实付 50）
    const cStartRes = await getRuntime().worker.fetch(`http://${l2Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chainB1.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'c4-cb1@example.test',
        payment_method: 'balance',
        group_buy_mode: 'start',
      }),
    });
    expect(cStartRes.status).toBe(200);
    const cStartBody = (await cStartRes.json()) as {
      order: { order_no: string; group_buy_session: { code: string } };
    };

    // 买家2 在 L2 使用 epay + 4 元分站优惠券参团（实付 46）
    const cJoinRes = await getRuntime().worker.fetch(`http://${l2Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${chainB2.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'c4-cb2@example.test',
        payment_method: 'epay',
        coupon_code: 'C4GBSAVE4',
        group_buy_mode: 'join',
        group_buy_code: cStartBody.order.group_buy_session.code,
      }),
    });
    expect(cJoinRes.status).toBe(200);
    const cJoinBody = (await cJoinRes.json()) as {
      order: { order_no: string; total_amount: number };
      payment_intent: { intent_no: string };
    };
    expect(cJoinBody.order.total_amount).toBe(46);

    const chainPay = await completePayment(cJoinBody.payment_intent.intent_no, 'EPAY-C4-CHAIN', 4600);
    expect(chainPay.ok).toBe(true);

    await sendUpstreamWebhook(cStartBody.order.order_no, 'C4-CARD-CHAIN-BAL');
    await sendUpstreamWebhook(cJoinBody.order.order_no, 'C4-CARD-CHAIN-EPAY');

    const [cOrd1After] = await db.select().from(orders).where(eq(orders.orderNo, cStartBody.order.order_no));
    const [cOrd2After] = await db.select().from(orders).where(eq(orders.orderNo, cJoinBody.order.order_no));
    // 无券单：L2 得 50 - 40 = 10，L1 得 (0.8 - 0.6) * 50 = 10 -> commissionAmount = 20
    expect(cOrd1After.commissionAmount).toBe(20);
    // 用券 4 元单：L2 得 46 - 40 = 6，L1 仍按拼团价 50 得 (0.8 - 0.6) * 50 = 10 -> commissionAmount = 16
    expect(cOrd2After.commissionAmount).toBe(16);
    expect((await db.select().from(users).where(eq(users.id, l2User.id)))[0].balance).toBe(16);
    expect((await db.select().from(users).where(eq(users.id, l1User.id)))[0].balance).toBe(20);
  });

  it('D1-GB-SYNC-VS-ASYNC-PARITY Bug A 回归：独立分站与多级分站(含券+推广金混付)本地卡密同步成团与异步上游 0 偏差', async () => {
    const db = createDb(getRuntime().d1);

    const [group] = await db
      .insert(categoryGroups)
      .values({ slug: 'gbsync', name: '同步拼团组' })
      .returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'gbsync-cat', name: '同步拼团类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'gbsync-prod',
        title: '本地卡密同步拼团商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 50,
        groupBuyHours: 12,
      })
      .returning();
    await db.insert(productCards).values([
      { productId: prod.id, specId: 'std', cardContent: 'GB-SYNC-C1', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'GB-SYNC-C2', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'GB-SYNC-C3', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'GB-SYNC-C4', status: 'available' },
    ]);

    const [tParent] = await db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'gbs_t1', name: '同步总代', levelRank: 2, discountRate: 0.6 })
      .returning();
    const [tSeller] = await db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'gbs_t2', name: '同步分站', levelRank: 1, discountRate: 0.8 })
      .returning();

    const registerUser = async (
      tenantSlug: string,
      email: string,
      opts?: { balance?: number; promoBalance?: number }
    ) => {
      const reg = await getRuntime().worker.fetch(`http://${tenantSlug}.localhost/api/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'Password123!' }),
      });
      expect(reg.status).toBe(200);
      const data = (await reg.json()) as { token: string; user: { id: number } };
      if ((opts?.balance ?? 0) > 0 || (opts?.promoBalance ?? 0) > 0) {
        await db
          .update(users)
          .set({ balance: opts?.balance ?? 0, promoBalance: opts?.promoBalance ?? 0 })
          .where(eq(users.id, data.user.id));
      }
      return data;
    };

    // 1. 独立 0.8 折分站本地卡密同步成团：2 单实付均 50 -> 各自佣金 10，累计 20（与异步上游完全一致）
    const [soloUser] = await db
      .insert(users)
      .values({
        email: 'gbs-solo@example.test',
        displayName: '同步独立站长',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [soloAgent] = await db
      .insert(agents)
      .values({
        userId: soloUser.id,
        tierId: tSeller.id,
        slug: 'gbs-solo-shop',
        brandName: '同步独立分站',
        apiKey: 'gbs-solo-key',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    const sb1 = await registerUser(soloAgent.slug, 'gbs-sb1@example.test', { balance: 100 });
    const sb2 = await registerUser(soloAgent.slug, 'gbs-sb2@example.test', { balance: 100 });

    const sStartRes = await getRuntime().worker.fetch(`http://${soloAgent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sb1.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'gbs-sb1@example.test',
        payment_method: 'balance',
        group_buy_mode: 'start',
      }),
    });
    expect(sStartRes.status).toBe(200);
    const sStartBody = (await sStartRes.json()) as {
      order: { order_no: string; group_buy_session: { code: string } };
    };

    const sJoinRes = await getRuntime().worker.fetch(`http://${soloAgent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${sb2.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'gbs-sb2@example.test',
        payment_method: 'balance',
        group_buy_mode: 'join',
        group_buy_code: sStartBody.order.group_buy_session.code,
      }),
    });
    expect(sJoinRes.status).toBe(200);
    const sJoinBody = (await sJoinRes.json()) as { order: { order_no: string; status: string } };
    expect(sJoinBody.order.status).toBe('delivered');

    const [sOrd1] = await db.select().from(orders).where(eq(orders.orderNo, sStartBody.order.order_no));
    const [sOrd2] = await db.select().from(orders).where(eq(orders.orderNo, sJoinBody.order.order_no));
    expect(sOrd1.status).toBe('delivered');
    expect(sOrd2.status).toBe('delivered');
    expect(sOrd1.commissionAmount).toBe(10);
    expect(sOrd2.commissionAmount).toBe(10);
    expect((await db.select().from(users).where(eq(users.id, soloUser.id)))[0].balance).toBe(20);

    // 2. 多级分站 L1(0.6) -> L2(0.8) + 4 元分站券 + 5 元推广金混付（实付 41）本地同步成团：
    //    无券单：L2=10, L1=10（commissionAmount=20）
    //    券+推广金混付实付 41 单：L2=1, L1=10（commissionAmount=11，与异步上游 0 偏差）
    const [l1User] = await db
      .insert(users)
      .values({
        email: 'gbs-l1@example.test',
        displayName: '同步总代L1',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l1Agent] = await db
      .insert(agents)
      .values({
        userId: l1User.id,
        tierId: tParent.id,
        slug: 'gbs-l1-shop',
        brandName: '同步总代站',
        apiKey: 'gbs-l1-key',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();
    const [l2User] = await db
      .insert(users)
      .values({
        email: 'gbs-l2@example.test',
        displayName: '同步子站L2',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [l2Agent] = await db
      .insert(agents)
      .values({
        userId: l2User.id,
        tierId: tSeller.id,
        parentAgentId: l1Agent.id,
        ancestorPath: `/${l1Agent.id}/`,
        slug: 'gbs-l2-shop',
        brandName: '同步子分站',
        apiKey: 'gbs-l2-key',
        status: 'active',
      })
      .returning();
    await db.insert(coupons).values({
      ownerAgentId: l2Agent.id,
      code: 'GBSYNC4',
      name: '同步拼团4元券',
      discountType: 'fixed',
      discountValue: 4,
      maxUses: 10,
      usedCount: 0,
      isActive: 1,
    });

    const cb1 = await registerUser(l2Agent.slug, 'gbs-cb1@example.test', { balance: 100 });
    const cb2 = await registerUser(l2Agent.slug, 'gbs-cb2@example.test', {
      balance: 100,
      promoBalance: 5,
    });

    const cStartRes = await getRuntime().worker.fetch(`http://${l2Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cb1.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'gbs-cb1@example.test',
        payment_method: 'balance',
        group_buy_mode: 'start',
      }),
    });
    expect(cStartRes.status).toBe(200);
    const cStartBody = (await cStartRes.json()) as {
      order: { order_no: string; group_buy_session: { code: string } };
    };

    const cJoinRes = await getRuntime().worker.fetch(`http://${l2Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cb2.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'gbs-cb2@example.test',
        payment_method: 'balance',
        coupon_code: 'GBSYNC4',
        use_promo_balance: true,
        group_buy_mode: 'join',
        group_buy_code: cStartBody.order.group_buy_session.code,
      }),
    });
    expect(cJoinRes.status).toBe(200);
    const cJoinBody = (await cJoinRes.json()) as {
      order: { order_no: string; status: string; total_amount: number; promo_used_amount: number };
    };
    expect(cJoinBody.order.status).toBe('delivered');
    expect(cJoinBody.order.total_amount).toBe(41);
    expect(cJoinBody.order.promo_used_amount).toBe(5);

    const [cOrd1] = await db.select().from(orders).where(eq(orders.orderNo, cStartBody.order.order_no));
    const [cOrd2] = await db.select().from(orders).where(eq(orders.orderNo, cJoinBody.order.order_no));
    expect(cOrd1.status).toBe('delivered');
    expect(cOrd2.status).toBe('delivered');
    expect(cOrd1.commissionAmount).toBe(20);
    expect(cOrd2.commissionAmount).toBe(11);
    expect((await db.select().from(users).where(eq(users.id, l2User.id)))[0].balance).toBe(11);
    expect((await db.select().from(users).where(eq(users.id, l1User.id)))[0].balance).toBe(20);
  });

  it('D1-GB-AGENT-BUYER-RETAIL-GUARD Bug B 回归：代理参团屏蔽批发身份(推广金保底价/放行零售券/epay异步走零售/主站不派极差)', async () => {
    const adminToken = await initAdminToken();
    const db = createDb(getRuntime().d1);

    await db
      .insert(paymentPlugins)
      .values({
        id: 'epay',
        name: '易支付测试',
        description: '测试网关',
        enabled: 1,
        configJson: JSON.stringify({
          api_url: 'https://epay.example.test',
          pid: '10001',
          key: 'test_epay_key_123',
          pay_type: 'alipay',
        }),
      })
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: {
          enabled: 1,
          configJson: JSON.stringify({
            api_url: 'https://epay.example.test',
            pid: '10001',
            key: 'test_epay_key_123',
            pay_type: 'alipay',
          }),
        },
      });

    const [group] = await db.insert(categoryGroups).values({ slug: 'gbbugb', name: 'BugB组' }).returning();
    const [cat] = await db
      .insert(categories)
      .values({ groupId: group.id, slug: 'gbbugb-cat', name: 'BugB类' })
      .returning();
    const [prod] = await db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'gbbugb-prod',
        title: '代理参团零售隔离商品',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 50,
        groupBuyHours: 12,
      })
      .returning();

    const whSecret = 'bugb_up_wh_secret';
    const upCreateRes = await getRuntime().worker.fetch('/api/admin/upstreams', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({
        name: 'BugB异步上游源',
        adapter_type: 'generic_json',
        base_url: 'https://supplier-bugb.example.test',
        order_url: 'https://supplier-bugb.example.test/api/order',
        webhook_secret: whSecret,
      }),
    });
    expect(upCreateRes.status).toBe(200);
    const upSrc = (await upCreateRes.json()) as { id: number };
    await db.insert(productUpstreamBindings).values({
      productId: prod.id,
      specId: 'std',
      sourceId: upSrc.id,
      upstreamItemId: 'BUGB-UP-ITEM',
      fulfillmentMode: 'upstream_only',
      routingStrategy: 'priority',
      priority: 1,
      cachedCost: 25,
      cachedStock: 30,
      isEnabled: 1,
    });

    const [tL1] = await db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'bugb_t1', name: 'BugB总代', levelRank: 2, discountRate: 0.6 })
      .returning();
    const [tL2] = await db
      .insert(agentTiers)
      .values({ ownerAgentId: 0, code: 'bugb_t2', name: 'BugB子代理', levelRank: 1, discountRate: 0.8 })
      .returning();

    // 主站注册 L1（同时为主站直属代理与 l1-shop 站长）
    const l1Reg = await getRuntime().worker.fetch('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bugb-l1@example.test', password: 'Password123!' }),
    });
    expect(l1Reg.status).toBe(200);
    const l1Auth = (await l1Reg.json()) as { token: string; user: { id: number } };
    await db
      .update(users)
      .set({ role: 'agent', balance: 0, promoBalance: 100 })
      .where(eq(users.id, l1Auth.user.id));
    const [l1Agent] = await db
      .insert(agents)
      .values({
        userId: l1Auth.user.id,
        tierId: tL1.id,
        slug: 'bugb-l1-shop',
        brandName: 'BugB L1分站',
        apiKey: 'bugb-l1-key',
        status: 'active',
        ancestorPath: '/',
      })
      .returning();

    // 在 L1 分站注册 L2 并提升为 L1 直属下级代理（discountRate=0.8）
    const l2Reg = await getRuntime().worker.fetch(`http://${l1Agent.slug}.localhost/api/auth/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bugb-l2@example.test', password: 'Password123!' }),
    });
    expect(l2Reg.status).toBe(200);
    const l2Auth = (await l2Reg.json()) as { token: string; user: { id: number } };
    await db
      .update(users)
      .set({ role: 'agent', balance: 200, promoBalance: 100 })
      .where(eq(users.id, l2Auth.user.id));
    await db.insert(agents).values({
      userId: l2Auth.user.id,
      tierId: tL2.id,
      parentAgentId: l1Agent.id,
      ancestorPath: `/${l1Agent.id}/`,
      slug: 'bugb-l2-shop',
      brandName: 'BugB L2分站',
      apiKey: 'bugb-l2-key',
      status: 'active',
    });

    // L1 分站 4 元零售优惠券
    await db.insert(coupons).values({
      ownerAgentId: l1Agent.id,
      code: 'L1CPN4',
      name: 'L1拼团4元零售券',
      discountType: 'fixed',
      discountValue: 4,
      maxUses: 10,
      usedCount: 0,
      isActive: 1,
    });

    // ① L2 在 L1 分站用 balance + use_promo_balance: true 参团：受 50 - 30 = 20 钳位保护，不击穿 L1 拿货底价 30
    const promoRes = await getRuntime().worker.fetch(`http://${l1Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l2Auth.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'bugb-l2@example.test',
        payment_method: 'balance',
        use_promo_balance: true,
        group_buy_mode: 'start',
      }),
    });
    expect(promoRes.status).toBe(200);
    const promoBody = (await promoRes.json()) as {
      order: { promo_used_amount: number; total_amount: number; payment_method: string };
    };
    expect(promoBody.order.promo_used_amount).toBe(20);
    expect(promoBody.order.total_amount).toBe(30);
    expect(promoBody.order.payment_method).toBe('balance');

    // ② L2 在 L1 分站使用 L1CPN4 4 元零售券下单：不再误拒 400，且 total_amount === 46，快照 buyer_wholesale_agent_id === 0
    const couponRes = await getRuntime().worker.fetch(`http://${l1Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l2Auth.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'bugb-l2@example.test',
        payment_method: 'epay',
        coupon_code: 'L1CPN4',
        group_buy_mode: 'start',
      }),
    });
    expect(couponRes.status).toBe(200);
    const couponBody = (await couponRes.json()) as {
      order: { total_amount: number };
      payment_intent: { intent_no: string };
    };
    expect(couponBody.order.total_amount).toBe(46);
    const [cpnIntent] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, couponBody.payment_intent.intent_no));
    expect(JSON.parse(cpnIntent.payloadJson).buyer_wholesale_agent_id).toBe(0);

    // ③ L2 在 L1 分站 epay 开团（实付 50）+ L1 站长在自己分站 L1 epay 参团（实付 50）-> 上游异步出卡均按零售结算使 L1 各获 20
    const l2EpayStart = await getRuntime().worker.fetch(`http://${l1Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l2Auth.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'bugb-l2@example.test',
        payment_method: 'epay',
        group_buy_mode: 'start',
      }),
    });
    expect(l2EpayStart.status).toBe(200);
    const l2EpayBody = (await l2EpayStart.json()) as {
      order: { order_no: string };
      payment_intent: { intent_no: string };
    };
    const [l2Intent] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, l2EpayBody.payment_intent.intent_no));
    expect(JSON.parse(l2Intent.payloadJson).buyer_wholesale_agent_id).toBe(0);
    expect((await completePayment(l2EpayBody.payment_intent.intent_no, 'EPAY-BUGB-L2', 5000)).ok).toBe(true);

    const [l2Sess] = await db
      .select()
      .from(groupBuySessions)
      .where(eq(groupBuySessions.leaderUserId, l2Auth.user.id))
      .orderBy(sql`${groupBuySessions.id} desc`)
      .limit(1);

    const l1EpayJoin = await getRuntime().worker.fetch(`http://${l1Agent.slug}.localhost/api/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l1Auth.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'bugb-l1@example.test',
        payment_method: 'epay',
        group_buy_mode: 'join',
        group_buy_code: l2Sess.code,
      }),
    });
    expect(l1EpayJoin.status).toBe(200);
    const l1EpayBody = (await l1EpayJoin.json()) as {
      order: { order_no: string };
      payment_intent: { intent_no: string };
    };
    const [l1Intent] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, l1EpayBody.payment_intent.intent_no));
    expect(JSON.parse(l1Intent.payloadJson).buyer_wholesale_agent_id).toBe(0);
    expect((await completePayment(l1EpayBody.payment_intent.intent_no, 'EPAY-BUGB-L1', 5000)).ok).toBe(true);

    const sendBugBWebhook = async (localOrderNo: string, card: string) => {
      const [upOrder] = await db
        .select()
        .from(upstreamOrders)
        .where(eq(upstreamOrders.localOrderNo, localOrderNo));
      expect(upOrder).toBeDefined();
      const payload: Record<string, unknown> = {
        out_trade_no: upOrder.idempotencyOutTradeNo,
        trade_no: upOrder.upstreamOrderNo || `UP-${localOrderNo}`,
        status: 'succeeded',
        cards: [card],
        cost: 25,
      };
      payload.sign = await signUpstreamParams('hmac_sha256', payload, whSecret);
      const whRes = await getRuntime().worker.fetch(`/api/webhooks/upstream/${upSrc.id}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      expect(whRes.status).toBe(200);
    };

    await sendBugBWebhook(l2EpayBody.order.order_no, 'BUGB-CARD-L2');
    await sendBugBWebhook(l1EpayBody.order.order_no, 'BUGB-CARD-L1');

    const [l2OrdAfter] = await db.select().from(orders).where(eq(orders.orderNo, l2EpayBody.order.order_no));
    const [l1OrdAfter] = await db.select().from(orders).where(eq(orders.orderNo, l1EpayBody.order.order_no));
    expect(l2OrdAfter.commissionAmount).toBe(20);
    expect(l1OrdAfter.commissionAmount).toBe(20);
    expect((await db.select().from(users).where(eq(users.id, l1Auth.user.id)))[0].balance).toBe(40);
    expect(
      (
        await db
          .select()
          .from(commissionLedger)
          .where(eq(commissionLedger.orderNo, l2EpayBody.order.order_no))
      ).map((r) => r.rewardType)
    ).toEqual(['direct_sale']);
    expect(
      (
        await db
          .select()
          .from(commissionLedger)
          .where(eq(commissionLedger.orderNo, l1EpayBody.order.order_no))
      ).map((r) => r.rewardType)
    ).toEqual(['direct_sale']);

    // ④ 主站直属代理的直属下级代理（或主站代理）用 epay 在主站参团：不写 buyer_wholesale_agent_id 且不派极差
    // 构造主站直属代理 M1 -> M2，让 M1 在主站开团、另一个主站代理 M1B 参团，验证主站均不写 wholesale_id 且不派极差
    const m1Reg = await getRuntime().worker.fetch('http://localhost/api/auth/register', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'bugb-m1@example.test', password: 'Password123!' }),
    });
    expect(m1Reg.status).toBe(200);
    const m1Auth = (await m1Reg.json()) as { token: string; user: { id: number } };
    await db.update(users).set({ role: 'agent', balance: 0 }).where(eq(users.id, m1Auth.user.id));
    await db.insert(agents).values({
      userId: m1Auth.user.id,
      tierId: tL2.id,
      parentAgentId: l1Agent.id,
      ancestorPath: `/${l1Agent.id}/`,
      slug: 'bugb-m1-shop',
      brandName: 'BugB 主站直属下级',
      apiKey: 'bugb-m1-key',
      status: 'active',
    });

    const m1MainStart = await getRuntime().worker.fetch('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${m1Auth.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'bugb-m1@example.test',
        payment_method: 'epay',
        group_buy_mode: 'start',
      }),
    });
    expect(m1MainStart.status).toBe(200);
    const m1MainBody = (await m1MainStart.json()) as {
      order: { order_no: string };
      payment_intent: { intent_no: string };
    };
    const [m1Intent] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, m1MainBody.payment_intent.intent_no));
    expect(JSON.parse(m1Intent.payloadJson).buyer_wholesale_agent_id).toBe(0);
    expect((await completePayment(m1MainBody.payment_intent.intent_no, 'EPAY-BUGB-M1', 5000)).ok).toBe(true);

    const [m1Sess] = await db
      .select()
      .from(groupBuySessions)
      .where(eq(groupBuySessions.leaderUserId, m1Auth.user.id))
      .limit(1);

    const l1MainJoin = await getRuntime().worker.fetch('http://localhost/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${l1Auth.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'bugb-l1@example.test',
        payment_method: 'epay',
        group_buy_mode: 'join',
        group_buy_code: m1Sess.code,
      }),
    });
    expect(l1MainJoin.status).toBe(200);
    const l1MainBody = (await l1MainJoin.json()) as {
      order: { order_no: string };
      payment_intent: { intent_no: string };
    };
    const [l1MainIntent] = await db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, l1MainBody.payment_intent.intent_no));
    expect(JSON.parse(l1MainIntent.payloadJson).buyer_wholesale_agent_id).toBe(0);
    expect((await completePayment(l1MainBody.payment_intent.intent_no, 'EPAY-BUGB-L1M', 5000)).ok).toBe(true);

    await sendBugBWebhook(m1MainBody.order.order_no, 'BUGB-CARD-MAIN-1');
    await sendBugBWebhook(l1MainBody.order.order_no, 'BUGB-CARD-MAIN-2');

    expect((await db.select().from(users).where(eq(users.id, l1Auth.user.id)))[0].balance).toBe(40);
    expect(
      await db.select().from(commissionLedger).where(eq(commissionLedger.orderNo, m1MainBody.order.order_no))
    ).toHaveLength(0);
    expect(
      await db.select().from(commissionLedger).where(eq(commissionLedger.orderNo, l1MainBody.order.order_no))
    ).toHaveLength(0);
  });
});
