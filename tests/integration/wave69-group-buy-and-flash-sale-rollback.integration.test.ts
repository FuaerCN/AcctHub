import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  categories,
  categoryGroups,
  groupBuyMembers,
  groupBuySessions,
  orders,
  paymentIntents,
  products,
  users,
  walletTransactions,
} from '../../worker/db/schema/index';
import { fulfillCompletedGroupBuySession } from '../../worker/domains/commerce/group-buy.fulfill.service';
import * as groupBuyRepo from '../../worker/domains/commerce/group-buy.repo';
import {
  postBalanceOrderStock,
  readBalanceOrderStock,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { claimFlashSaleWithCheckpointRepo } from '../../worker/domains/payment/payment.fulfill.repo';
import * as fulfillResume from '../../worker/domains/payment/payment.fulfill-resume';
import { claimPaidIntentForFulfillRetryAtomic } from '../../worker/domains/payment/payment.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 69：拼团交付后置分润防并发退款幽灵佣金、空起点秒杀跨轮次守卫与崩溃恢复库存回补', () => {
  let ctx: TestAppContext;
  let productId: number;
  let buyerUserId: number;
  let agentId: number;
  let agentUserId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w69-group', name: 'Wave69 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'w69-cat', name: 'Wave69 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'w69-gb-flash-prod',
        title: 'Wave69 GroupBuy & FlashSale Product',
        basePrice: 100,
        specsJson: JSON.stringify([{ id: 'default', name: '默认规格', price: 100 }]),
        isActive: 1,
        stockMode: 'manual',
        deliveryType: 'manual',
        manualStock: 10,
        salesCount: 0,
        flashSalePrice: 50,
        flashSaleStartAt: '',
        flashSaleEndAt: '2026-12-20T00:00:00.000Z',
        flashSaleLimit: 5,
        flashSaleSold: 0,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 60,
        groupBuyHours: 24,
      })
      .returning({ id: products.id });
    productId = prod.id;

    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'w69-buyer@example.test',
        passwordHash: 'hash_w69_buyer',
        displayName: 'Wave69 Buyer',
        role: 'member',
        balance: 500,
      })
      .returning({ id: users.id });
    buyerUserId = buyer.id;

    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        email: 'w69-agent@example.test',
        passwordHash: 'hash_w69_agent',
        displayName: 'Wave69 Agent',
        role: 'member',
        balance: 0,
      })
      .returning({ id: users.id });
    agentUserId = agentUser.id;

    const [agent] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUserId,
        slug: 'w69site',
        brandName: 'Wave69 Site',
        apiKey: 'ak_w69_test',
        commissionRate: 0.2,
        status: 'active',
      })
      .returning({ id: agents.id });
    agentId = agent.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('[W69-1] skips agent profit settlement when group-buy fulfillment CAS loses to concurrent refund, and credits commission after CAS win', async () => {
    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW69RACE1',
        siteAgentId: agentId,
        productId,
        specId: 'default',
        leaderUserId: buyerUserId,
        leaderName: 'Wave69 Buyer',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 60,
        status: 'completed',
        expiresAt: '2026-12-25T00:00:00.000Z',
        completedAt: '2026-12-14T00:00:00.000Z',
      })
      .returning();

    const refundedOrderNo = 'ORD-W69-GB-RACE-REFUND';
    await ctx.db.insert(orders).values({
      orderNo: refundedOrderNo,
      publicOrderNo: refundedOrderNo,
      userId: buyerUserId,
      agentId,
      productId,
      productOwnerAgentId: 0,
      productTitle: 'Wave69 GroupBuy & FlashSale Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 80,
      totalAmount: 80,
      commissionAmount: 0,
      contactEmail: 'w69-buyer@example.test',
      paymentMethod: 'balance',
      settlementMode: 'platform_collect',
      status: 'grouping',
      groupBuySessionId: session.id,
    });
    const [raceMember] = await ctx.db
      .insert(groupBuyMembers)
      .values({
        sessionId: session.id,
        userId: buyerUserId,
        orderNo: refundedOrderNo,
        email: 'w69-buyer@example.test',
        paidAmount: 80,
        promoUsedAmount: 0,
        status: 'paid',
      })
      .returning();

    // 模拟并发退款在履约写终态 CAS 前抢先将订单置为 refunded
    const realFinalize = groupBuyRepo.updateGroupBuyOrderFulfilledRepo;
    vi.spyOn(groupBuyRepo, 'updateGroupBuyOrderFulfilledRepo').mockImplementationOnce(
      async (db, orderNo, patch) => {
        await db.update(orders).set({ status: 'refunded' }).where(eq(orders.orderNo, orderNo));
        return realFinalize(db, orderNo, patch);
      }
    );

    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://w69.example.test');

    const [agentAfterRace] = await ctx.db.select().from(agents).where(eq(agents.id, agentId));
    const [agentUserAfterRace] = await ctx.db.select().from(users).where(eq(users.id, agentUserId));
    const logsAfterRace = await ctx.db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, agentUserId));
    const [prodAfterRace] = await ctx.db.select().from(products).where(eq(products.id, productId));
    const [memberAfterRace] = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.id, raceMember.id));

    expect(Number(agentAfterRace.totalCommission)).toBe(0);
    expect(Number(agentAfterRace.totalRevenue)).toBe(0);
    expect(Number(agentUserAfterRace.balance)).toBe(0);
    expect(logsAfterRace).toHaveLength(0);
    expect(prodAfterRace.manualStock).toBe(10);
    expect(prodAfterRace.salesCount).toBe(0);
    expect(memberAfterRace.status).toBe('refunded');

    // 验证正常成团交付在 CAS 成功后正确结算并回写订单佣金
    const winOrderNo = 'ORD-W69-GB-WIN';
    await ctx.db.insert(orders).values({
      orderNo: winOrderNo,
      publicOrderNo: winOrderNo,
      userId: buyerUserId,
      agentId,
      productId,
      productOwnerAgentId: 0,
      productTitle: 'Wave69 GroupBuy & FlashSale Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 80,
      totalAmount: 80,
      commissionAmount: 0,
      contactEmail: 'w69-buyer@example.test',
      paymentMethod: 'balance',
      settlementMode: 'platform_collect',
      status: 'grouping',
      groupBuySessionId: session.id,
    });
    const [winMember] = await ctx.db
      .insert(groupBuyMembers)
      .values({
        sessionId: session.id,
        userId: agentUserId,
        orderNo: winOrderNo,
        email: 'w69-agent@example.test',
        paidAmount: 80,
        promoUsedAmount: 0,
        status: 'paid',
      })
      .returning();

    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, 'https://w69.example.test');

    const [winOrderAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, winOrderNo));
    const [winMemberAfter] = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.id, winMember.id));
    const logsAfterWin = await ctx.db
      .select()
      .from(walletTransactions)
      .where(eq(walletTransactions.userId, agentUserId));
    const [agentUserAfterWin] = await ctx.db.select().from(users).where(eq(users.id, agentUserId));

    expect(winOrderAfter.status).toBe('paid');
    expect(Number(winOrderAfter.commissionAmount)).toBeGreaterThan(0);
    expect(Number(agentUserAfterWin.balance)).toBeGreaterThan(0);
    expect(winMemberAfter.status).toBe('fulfilled');
    expect(logsAfterWin.length).toBeGreaterThan(0);
  });

  it('[W69-2] rejects rotated flash-sale campaigns even when original flashSaleStartAt was empty string or only flashSaleEndAt changed', async () => {
    const intentNo = 'PI-W69-FLASH-EMPTY-START';
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: 'ORD-W69-FLASH-1',
      provider: 'stripe',
      providerTradeNo: 'pi_w69_flash_1',
      userId: buyerUserId,
      amountCny: 100,
      payAmount: 100,
      status: 'paid',
      fulfillStatus: 'failed',
      expiresAt: '2026-12-25T00:00:00.000Z',
      payloadJson: JSON.stringify({
        fulfillment: {
          isFlashSale: true,
          flashSaleStartAt: '',
          flashSaleEndAt: '2026-12-20T00:00:00.000Z',
        },
      }),
    });

    const claimedLease = await claimPaidIntentForFulfillRetryAtomic(ctx.db, intentNo);
    const lease = claimedLease?.fulfill_lease_token
      ? { intentNo, token: claimedLease.fulfill_lease_token }
      : null;
    expect(lease).not.toBeNull();
    if (!lease) return;

    // 场景 A：原秒杀起点为空字符串，管理员切换到带起点的新一轮秒杀
    await ctx.db
      .update(products)
      .set({
        flashSaleStartAt: '2026-12-21T00:00:00.000Z',
        flashSaleEndAt: '2026-12-22T00:00:00.000Z',
        flashSaleSold: 0,
      })
      .where(eq(products.id, productId));

    const claimRotatedStart = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId,
      qty: 2,
      lease,
      expectedFlashSaleStartAt: '',
      expectedFlashSaleEndAt: '2026-12-20T00:00:00.000Z',
    });
    expect(claimRotatedStart).toBe(false);

    // 场景 B：新一轮秒杀仍为空起点，但结束时间已切换为新场次
    await ctx.db
      .update(products)
      .set({
        flashSaleStartAt: '',
        flashSaleEndAt: '2026-12-25T00:00:00.000Z',
        flashSaleSold: 0,
      })
      .where(eq(products.id, productId));

    const claimRotatedEnd = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId,
      qty: 2,
      lease,
      expectedFlashSaleStartAt: '',
      expectedFlashSaleEndAt: '2026-12-20T00:00:00.000Z',
    });
    expect(claimRotatedEnd).toBe(false);

    const [prodAfterRejects] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(prodAfterRejects.flashSaleSold).toBe(0);

    // 场景 C：起止时间均匹配当前活动场次时正常占位
    const claimMatched = await claimFlashSaleWithCheckpointRepo(ctx.db, {
      productId,
      qty: 2,
      lease,
      expectedFlashSaleStartAt: '',
      expectedFlashSaleEndAt: '2026-12-25T00:00:00.000Z',
    });
    expect(claimMatched).toBe(true);

    const [prodAfterClaim] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(prodAfterClaim.flashSaleSold).toBe(2);
  });

  it('[W69-3] rolls back local stock checkpoint when group-buy processing crash recovery fails with !resumed.ok', async () => {
    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW69RESUME',
        siteAgentId: 0,
        productId,
        specId: 'default',
        leaderUserId: buyerUserId,
        leaderName: 'Wave69 Buyer',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 60,
        status: 'completed',
        expiresAt: '2026-12-25T00:00:00.000Z',
        completedAt: '2026-12-14T00:00:00.000Z',
      })
      .returning();

    const orderNo = 'ORD-W69-GB-CRASH-RESUME';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: orderNo,
      userId: buyerUserId,
      agentId: 0,
      productId,
      productOwnerAgentId: 0,
      productTitle: 'Wave69 GroupBuy & FlashSale Product',
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 60,
      totalAmount: 120,
      commissionAmount: 0,
      contactEmail: 'w69-buyer@example.test',
      paymentMethod: 'balance',
      settlementMode: 'platform_collect',
      status: 'processing',
      groupBuySessionId: session.id,
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId: buyerUserId,
      orderNo,
      email: 'w69-buyer@example.test',
      paidAmount: 120,
      promoUsedAmount: 0,
      status: 'paid',
    });

    // 模拟崩溃前已扣减本地手工库存并写入本地库存断点
    const posted = await postBalanceOrderStock(ctx.db, orderNo, {
      productId,
      quantity: 2,
      mode: 'manual',
    });
    expect(posted).not.toBeNull();
    const [prodBefore] = await ctx.db.select().from(products).where(eq(products.id, productId));
    expect(prodBefore.manualStock).toBe(8);
    expect(prodBefore.salesCount).toBe(2);

    vi.spyOn(fulfillResume, 'tryResumeExistingFulfillment').mockResolvedValueOnce({
      ok: false,
      conflictError: '恢复履约失败：上游或卡密校验中断',
      deliveredLines: [],
      orderStatus: 'fulfillment_failed',
      fulfillmentSource: 'local',
      upstreamSourceId: null,
      upstreamOrderNo: '',
      upstreamCostTotal: 0,
      upstreamStatus: 'none',
      upstreamError: '恢复履约失败：上游或卡密校验中断',
    });

    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, session, '', {
      allowProcessingRecovery: true,
    });

    const [orderAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    const [prodAfter] = await ctx.db.select().from(products).where(eq(products.id, productId));
    const checkpointAfter = await readBalanceOrderStock(ctx.db, orderNo);

    expect(orderAfter.status).toBe('fulfillment_failed');
    expect(prodAfter.manualStock).toBe(10);
    expect(prodAfter.salesCount).toBe(0);
    expect(checkpointAfter).toBeNull();
  });
});
