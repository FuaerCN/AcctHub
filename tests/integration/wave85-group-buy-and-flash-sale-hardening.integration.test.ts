import { eq, inArray } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  categories,
  categoryGroups,
  groupBuyMembers,
  groupBuySessions,
  orderRefunds,
  orders,
  productCards,
  products,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { approveRiskOrder } from '../../worker/domains/admin/admin.orders-cards.service';
import { fulfillCompletedGroupBuySession } from '../../worker/domains/commerce/group-buy.fulfill.service';
import { refundGroupBuyMemberAtomicallyRepo } from '../../worker/domains/commerce/group-buy.repo';
import {
  balanceOrderFlashSaleKey,
  balanceOrderFlashSaleStartKey,
  readImmediateRiskFlashSaleMarkerRepo,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { finalizeProcessingOrderCas } from '../../worker/domains/orders/orders.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 85：非余额秒杀配额回收、风控秒杀双时间戳防跨场次、拼团退款互斥与成团发卡冲突卡密回滚', () => {
  let ctx: TestAppContext;
  let productId: number;
  let userId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w85-group', name: 'Wave85 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w85-cat', name: 'Wave85 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w85-flash-gb-prod',
        title: 'Wave85 Flash & GroupBuy Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'cards',
        deliveryType: 'auto',
        flashSalePrice: 50,
        flashSaleStartAt: '',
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
        email: 'buyer-w85@example.test',
        passwordHash: 'hashed',
        displayName: 'Wave85 Buyer',
        role: 'user',
        balance: 200,
        promoBalance: 200,
      })
      .returning({ id: users.id });
    userId = user.id;
  });

  afterEach(() => {
    ctx.close();
  });

  it('1. 非余额即时秒杀单交付后必须同步清理 flash-sale 配额事件，零残留', async () => {
    await ctx.db.insert(productCards).values({
      productId,
      ownerAgentId: 0,
      specId: 'default',
      cardContent: 'W85-FLASH-CARD-001',
      status: 'available',
    });

    const authHeaders = await ctx.adminHeaders();
    await ctx.db.update(users).set({ promoBalance: 200 }).where(eq(users.role, 'admin'));

    // 全额推广金抵扣（totalAmount=0, fundedByBalance=false, guard=undefined）购买秒杀商品
    const res = await ctx.request('/api/orders', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'default',
        quantity: 1,
        contact_email: 'admin-w85@example.test',
        payment_method: 'balance',
        use_promo_balance: true,
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { order: { order_no: string; status: string } };
    expect(body.order.status).toBe('delivered');

    const [ord] = await ctx.db
      .select({ orderNo: orders.orderNo })
      .from(orders)
      .where(eq(orders.orderNo, body.order.order_no));
    expect(ord).toBeTruthy();

    const [prod] = await ctx.db
      .select({ flashSaleSold: products.flashSaleSold })
      .from(products)
      .where(eq(products.id, productId));
    expect(prod.flashSaleSold).toBe(1);

    const leftover = await ctx.db
      .select({ eventKey: walletEvents.eventKey })
      .from(walletEvents)
      .where(
        inArray(walletEvents.eventKey, [
          balanceOrderFlashSaleKey(ord.orderNo),
          balanceOrderFlashSaleStartKey(ord.orderNo),
        ])
      );
    expect(leftover).toHaveLength(0);
  });

  it('2. 即时风控待审秒杀单保存空 startAt + endAt 双指纹，切场次后人工放行必须 409 拦截', async () => {
    const orderNo = 'ORD-W85-RISK-FS-02';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      userId,
      productId,
      productTitle: 'Wave85 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      contactEmail: 'buyer-w85@example.test',
      paymentMethod: 'balance',
      status: 'processing',
    });

    const cas = await finalizeProcessingOrderCas(
      ctx.db,
      orderNo,
      { status: 'risk_review', riskFlag: 'HIGH_FREQ', riskNote: '测试风控挂起', deliveredPayload: '' },
      {
        riskFlashSaleQty: 1,
        riskFlashSaleStartAt: '',
        riskFlashSaleEndAt: '2026-12-20T00:00:00.000Z',
      }
    );
    expect(cas.updated).toBe(true);

    const marker = await readImmediateRiskFlashSaleMarkerRepo(ctx.db, orderNo);
    expect(marker).toEqual({
      quantity: 1,
      hasRoundMarker: true,
      flashSaleStartAt: '',
      flashSaleEndAt: '2026-12-20T00:00:00.000Z',
    });

    // 商品已切换到新场次（仍为空 startAt，但 endAt 不同），且补充了可用卡密
    await ctx.db
      .update(products)
      .set({
        flashSaleStartAt: '',
        flashSaleEndAt: '2027-02-01T00:00:00.000Z',
        flashSaleSold: 0,
      })
      .where(eq(products.id, productId));
    await ctx.db.insert(productCards).values({
      productId,
      ownerAgentId: 0,
      specId: 'default',
      cardContent: 'W85-FLASH-ROUND2-CARD',
      status: 'available',
    });

    await expect(
      approveRiskOrder(
        ctx.env,
        {
          actorUserId: 1,
          actorEmail: 'admin@example.test',
          actorRole: 'admin',
          ip: '127.0.0.1',
          userAgent: 'vitest',
        },
        orderNo,
        'https://shop.example.test'
      )
    ).rejects.toThrow(/原限时秒杀场次已切换结束/);

    const [prodAfter] = await ctx.db
      .select({ flashSaleSold: products.flashSaleSold })
      .from(products)
      .where(eq(products.id, productId));
    expect(prodAfter.flashSaleSold).toBe(0);
  });

  it('3. 拼团原子退款遇到在途 order_refunds 必须互斥拒退，严防双重打款', async () => {
    const orderNo = 'ORD-W85-GB-REFUND-RACE-03';
    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW85RACE',
        siteAgentId: 0,
        productId,
        specId: 'default',
        leaderUserId: userId,
        leaderName: 'Wave85 Buyer',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 60,
        status: 'expired_refunded',
        expiresAt: '2026-12-01T00:00:00.000Z',
      })
      .returning();

    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      userId,
      productId,
      productTitle: 'Wave85 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      contactEmail: 'buyer-w85@example.test',
      paymentMethod: 'balance',
      status: 'grouping',
      groupBuySessionId: session.id,
    });

    const [member] = await ctx.db
      .insert(groupBuyMembers)
      .values({
        sessionId: session.id,
        userId,
        orderNo,
        email: 'buyer-w85@example.test',
        paidAmount: 60,
        promoUsedAmount: 0,
        status: 'paid',
      })
      .returning();

    // 插入在途退款记录（status = pending）
    await ctx.db.insert(orderRefunds).values({
      orderNo,
      operationId: 'OP-W85-GB-REF-03',
      siteAgentId: 0,
      mode: 'automatic',
      route: 'wallet',
      status: 'pending',
      provider: 'wallet',
      originalPayment: 'balance',
      currency: 'CNY',
      amount: 60,
      amountCny: 60,
    });

    const blocked = await refundGroupBuyMemberAtomicallyRepo(ctx.db, {
      orderNo,
      userId,
      cashAmount: 60,
      promoAmount: 0,
      memberId: member.id,
      note: '超时拼团自动退团',
    });
    expect(blocked.applied).toBe(false);

    const [uBlocked] = await ctx.db
      .select({ balance: users.balance })
      .from(users)
      .where(eq(users.id, userId));
    expect(uBlocked.balance).toBe(200);

    // 退款单置为 failed 后，拼团自动退团可正常执行并入账
    await ctx.db.update(orderRefunds).set({ status: 'failed' }).where(eq(orderRefunds.orderNo, orderNo));

    const ok = await refundGroupBuyMemberAtomicallyRepo(ctx.db, {
      orderNo,
      userId,
      cashAmount: 60,
      promoAmount: 0,
      memberId: member.id,
      note: '超时拼团自动退团',
    });
    expect(ok.applied).toBe(true);

    const [uAfter] = await ctx.db.select({ balance: users.balance }).from(users).where(eq(users.id, userId));
    expect(uAfter.balance).toBe(260);
  });

  it('4. 成团发卡 CAS 被在途退款阻断时，必须立即回滚已认领的本地卡密至 available', async () => {
    const orderNo = 'ORD-W85-GB-CAS-ROLLBACK-04';
    const [card] = await ctx.db
      .insert(productCards)
      .values({
        productId,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: 'W85-GB-LIVE-CARD-004',
        status: 'available',
      })
      .returning();

    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW85ROLL',
        siteAgentId: 0,
        productId,
        specId: 'default',
        leaderUserId: userId,
        leaderName: 'Wave85 Buyer',
        requiredSize: 1,
        currentSize: 1,
        groupPrice: 60,
        status: 'completed',
        expiresAt: '2027-01-01T00:00:00.000Z',
        completedAt: '2026-12-14T00:00:00.000Z',
      })
      .returning();

    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      userId,
      productId,
      productTitle: 'Wave85 Flash & GroupBuy Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 60,
      contactEmail: 'buyer-w85@example.test',
      paymentMethod: 'balance',
      status: 'processing',
      groupBuySessionId: session.id,
    });

    await ctx.db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId,
      orderNo,
      email: 'buyer-w85@example.test',
      paidAmount: 60,
      promoUsedAmount: 0,
      status: 'paid',
    });

    // 在途退款已写入 order_refunds，但 orders.status 仍为 processing
    await ctx.db.insert(orderRefunds).values({
      orderNo,
      operationId: 'OP-W85-GB-CAS-04',
      siteAgentId: 0,
      mode: 'automatic',
      route: 'wallet',
      status: 'pending',
      provider: 'wallet',
      originalPayment: 'balance',
      currency: 'CNY',
      amount: 60,
      amountCny: 60,
    });

    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://shop.example.test', {
      allowProcessingRecovery: true,
    });

    // CAS 落败后必须释放已认领卡密回库存，且订单不得被推进为 delivered
    const [freshCard] = await ctx.db.select().from(productCards).where(eq(productCards.id, card.id));
    expect(freshCard.status).toBe('available');
    expect(freshCard.orderNo ?? '').toBe('');

    const [freshOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(freshOrd.status).toBe('processing');
  });
});
