import type { OrderWarrantyStatus } from '@shared/domain/warranty';
import { eq, sql } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
  groupBuyMembers,
  groupBuySessions,
  orders,
  paymentIntents,
  productCards,
  products,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { fulfillBundleCardsAtomically } from '../../worker/domains/commerce/bundle.service';
import {
  incrementBundleProductSalesWithSnapshotRepo,
  initBundleOrderClaimsRepo,
  markBundleOrderClaimsDoneRepo,
} from '../../worker/domains/commerce/bundle-claims.repo';
import {
  fulfillCompletedGroupBuySession,
  runScheduledGroupBuyMaintenance,
} from '../../worker/domains/commerce/group-buy.fulfill.service';
import * as fulfillmentService from '../../worker/domains/fulfillment/fulfillment.service';
import { executeInstantRetailOrder } from '../../worker/domains/orders/orders.instant';
import { compensateAsyncPostPayOutOfStock } from '../../worker/domains/payment/payment.fulfillment-compensation';
import type { PaymentFulfillLease } from '../../worker/domains/payment/payment.repo';
import { INVENTORY_CREDENTIAL_SCOPE, sealScopedVaultCredential } from '../../worker/infra/credential-storage';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 102：拼团与秒杀高并发库存回补、租约失守拦截与异常隔离', () => {
  let ctx: TestAppContext;
  let categoryId: number;

  beforeEach(async () => {
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w102', name: 'W102 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w102', name: 'W102 分类', groupId: grp.id })
      .returning();
    categoryId = cat.id;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx.close();
  });

  it('1. 组合套餐销量递增与终态固化在租约 guard 失效时返回失败并中断履约，严禁伪造成功快照', async () => {
    const [childProd] = await ctx.db
      .insert(products)
      .values({
        slug: 'child-w102',
        title: 'W102 子商品',
        categoryId,
        basePrice: 10,
        deliveryType: 'auto',
        stockMode: 'cards',
      })
      .returning();
    const [bundleProd] = await ctx.db
      .insert(products)
      .values({
        slug: 'bundle-w102',
        title: 'W102 组合套餐',
        categoryId,
        basePrice: 18,
        deliveryType: 'auto',
        stockMode: 'cards',
        bundleItemsJson: JSON.stringify([{ product_id: childProd.id, spec_id: 'default', quantity: 1 }]),
      })
      .returning();

    const sealedCard = await sealScopedVaultCredential(
      ctx.env,
      INVENTORY_CREDENTIAL_SCOPE,
      'W102-LOOP-CARD-01'
    );
    await ctx.db.insert(productCards).values({
      productId: childProd.id,
      ownerAgentId: 0,
      specId: 'default',
      cardContent: sealedCard,
      status: 'available',
      isLoop: 1,
    });

    const orderNo = 'ORD-W102-BUNDLE-GUARD';
    await initBundleOrderClaimsRepo(ctx.db, orderNo, {
      v: 1,
      step: 0,
      done: false,
      seats: [],
      manuals: [],
      sales: [],
    });

    const falseGuard = sql`1 = 0`;
    const salesRes = await incrementBundleProductSalesWithSnapshotRepo(ctx.db, {
      orderNo,
      productId: childProd.id,
      quantity: 1,
      nextSnapshot: { v: 1, step: 1, done: false, seats: [], manuals: [], sales: [[childProd.id, 1]] },
      guard: falseGuard,
    });
    expect(salesRes).toBeNull();

    const doneRes = await markBundleOrderClaimsDoneRepo(
      ctx.db,
      orderNo,
      { v: 1, step: 2, done: true, seats: [], manuals: [], sales: [], sealedPayload: 'x' },
      falseGuard
    );
    expect(doneRes).toBe(false);

    await expect(
      fulfillBundleCardsAtomically(ctx.env, ctx.db, {
        orderNo: 'ORD-W102-BUNDLE-GUARD-2',
        bundleProductId: bundleProd.id,
        bundleOwnerAgentId: 0,
        bundleItems: [{ product_id: childProd.id, spec_id: 'default', quantity: 1 }],
        quantity: 1,
        guard: falseGuard,
      })
    ).rejects.toThrow('组合套餐本地库存入账未完成');

    const [childAfter] = await ctx.db.select().from(products).where(eq(products.id, childProd.id));
    expect(childAfter.salesCount).toBe(0);
  });

  it('2. 余额秒杀即时单租约失效后履约失败不得无守卫误减秒杀销量或删单，防止与后台恢复竞态', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'w102-flash@example.com',
        passwordHash: 'hash',
        displayName: 'W102 买家',
        balance: 100,
      })
      .returning();

    const startAt = '2026-01-01 00:00:00';
    const endAt = '2099-12-31 23:59:59';
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'flash-w102',
        title: 'W102 秒杀商品',
        categoryId,
        basePrice: 50,
        deliveryType: 'auto',
        stockMode: 'cards',
        flashSalePrice: 19.9,
        flashSaleStartAt: startAt,
        flashSaleEndAt: endAt,
        flashSaleLimit: 10,
        flashSaleSold: 0,
      })
      .returning();

    const orderNo = 'ORD-W102-FLASH-LEASE';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W102-FLASH-LEASE',
      userId: buyer.id,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '标准版',
      quantity: 1,
      unitPrice: 19.9,
      totalAmount: 19.9,
      status: 'processing',
      contactEmail: buyer.email,
      paymentMethod: 'balance',
    });

    // 模拟已成功扣款并占位秒杀名额后，在履约阶段租约过期再返回失败，验证不会绕过 guard 误减秒杀销量或删单
    vi.spyOn(fulfillmentService, 'executeUnifiedFulfillment').mockImplementationOnce(async () => {
      await ctx.db
        .update(walletEvents)
        .set({ createdAt: '2020-01-01 00:00:00' })
        .where(eq(walletEvents.eventKey, JSON.stringify(['balance-order-debit', orderNo])));
      return {
        ok: false,
        conflictError: '模拟并发缺货',
        deliveredLines: [],
        orderStatus: 'fulfillment_failed',
        fulfillmentSource: 'local',
        upstreamSourceId: null,
        upstreamOrderNo: '',
        upstreamCostTotal: 0,
        upstreamStatus: 'none',
        upstreamError: 'oos',
      };
    });

    await expect(
      executeInstantRetailOrder(ctx.env, ctx.db, {
        tenant: {
          isSubAgent: false,
          agentId: null,
          ownerUserId: null,
          slug: null,
          brandName: 'AcctHub',
          brandTagline: null,
          supportLabel: null,
          supportUrl: null,
          supportNote: null,
          announcementBanner: null,
          markupPercent: 0,
          commissionRate: 0,
          resolvedVia: 'main',
        },
        tenantAgentId: null,
        currentSiteAgentId: 0,
        user: {
          id: buyer.id,
          site_agent_id: 0,
          email: buyer.email,
          display_name: buyer.displayName,
          role: 'user',
          balance: 100,
          total_recharged: 100,
          promo_balance: 0,
        },
        orderNo,
        publicNo: 'PUB-W102-FLASH-LEASE',
        reqOrigin: 'https://shop.example.com',
        buyerIp: '198.51.100.12',
        email: buyer.email,
        paymentMethod: 'balance',
        product: prod,
        specs: [{ id: 'default', name: '标准版', price: 50 }],
        selectedSpec: { id: 'default', name: '标准版', price: 50 },
        effectiveProductTitle: prod.title,
        qty: 1,
        unitPrice: 19.9,
        totalAmount: 19.9,
        discountAmount: 0,
        promoUsedAmount: 0,
        couponIdClaimed: null,
        buyerAgentForWholesale: null,
        stockMode: 'cards',
        deliveryType: 'auto',
        availability: {
          localCardAvail: 1,
          hasHealthyUpstream: false,
          forceUpstreamOnly: false,
          available: true,
        },
        commerce: {
          bundleItems: [],
          isFlashSaleActive: true,
          flashSalePrice: 19.9,
          groupBuyUnitPrice: null,
          selectedCardId: null,
          cardSelectFee: 0,
        },
        orderWarranty: {
          warranty_type: 'none',
          warranty_days: 0,
          warranty_summary: '',
          in_warranty: false,
          status: 'none',
          badge_label: '',
          expires_at: null,
          remaining_days: null,
        } satisfies OrderWarrantyStatus,
      })
    ).rejects.toThrow('模拟并发缺货');

    // 租约过期后，秒杀名额计数与原 processing 订单不得被无守卫路径误回滚或物理删除
    const [prodAfter] = await ctx.db.select().from(products).where(eq(products.id, prod.id));
    expect(prodAfter.flashSaleSold).toBe(1);
    const [orderAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    expect(orderAfter).toBeDefined();
    expect(orderAfter.status).toBe('processing');
  });

  it('3. 拼团成团发卡与定时巡检对单成员/单场次异常执行故障隔离，其余团员与超时场次继续完成履约与退款', async () => {
    const [u1] = await ctx.db
      .insert(users)
      .values({ email: 'gb-u1@example.com', passwordHash: 'h', displayName: '团员1', balance: 0 })
      .returning();
    const [u2] = await ctx.db
      .insert(users)
      .values({ email: 'gb-u2@example.com', passwordHash: 'h', displayName: '团员2', balance: 0 })
      .returning();
    const [u3] = await ctx.db
      .insert(users)
      .values({ email: 'gb-u3@example.com', passwordHash: 'h', displayName: '超时团员3', balance: 0 })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'gb-prod-w102',
        title: 'W102 拼团商品',
        categoryId,
        basePrice: 40,
        deliveryType: 'auto',
        stockMode: 'cards',
      })
      .returning();

    for (let i = 1; i <= 2; i++) {
      const sealed = await sealScopedVaultCredential(
        ctx.env,
        INVENTORY_CREDENTIAL_SCOPE,
        `GB-W102-CARD-${i}`
      );
      await ctx.db.insert(productCards).values({
        productId: prod.id,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: sealed,
        status: 'available',
      });
    }

    const [completedSession] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW102OK',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'default',
        leaderUserId: u1.id,
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 20,
        status: 'completed',
        expiresAt: '2099-01-01 00:00:00',
        completedAt: '2026-12-15 00:00:00',
      })
      .returning();

    await ctx.db.insert(orders).values([
      {
        orderNo: 'ORD-GB-W102-1',
        publicOrderNo: 'PUB-GB-W102-1',
        userId: u1.id,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'default',
        specName: '默认',
        quantity: 1,
        unitPrice: 20,
        totalAmount: 20,
        status: 'grouping',
        groupBuySessionId: completedSession.id,
        contactEmail: u1.email,
        paymentMethod: 'balance',
      },
      {
        orderNo: 'ORD-GB-W102-2',
        publicOrderNo: 'PUB-GB-W102-2',
        userId: u2.id,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'default',
        specName: '默认',
        quantity: 1,
        unitPrice: 20,
        totalAmount: 20,
        status: 'grouping',
        groupBuySessionId: completedSession.id,
        contactEmail: u2.email,
        paymentMethod: 'balance',
      },
    ]);
    await ctx.db.insert(groupBuyMembers).values([
      {
        sessionId: completedSession.id,
        userId: u1.id,
        orderNo: 'ORD-GB-W102-1',
        email: u1.email,
        paidAmount: 20,
        promoUsedAmount: 0,
        status: 'paid',
      },
      {
        sessionId: completedSession.id,
        userId: u2.id,
        orderNo: 'ORD-GB-W102-2',
        email: u2.email,
        paidAmount: 20,
        promoUsedAmount: 0,
        status: 'paid',
      },
    ]);

    // 注入第 1 位团员落库时的瞬态加密异常，验证第 2 位团员仍能正常完成发卡而不被连带中断
    const subtleSpy = vi
      .spyOn(crypto.subtle, 'encrypt')
      .mockRejectedValueOnce(new Error('transient subtle blip'));
    await fulfillCompletedGroupBuySession(ctx.env, ctx.db, completedSession, 'https://shop.example.com');
    subtleSpy.mockRestore();

    const [ord1] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-GB-W102-1'));
    const [ord2] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-GB-W102-2'));
    expect(ord1.status).toBe('processing');
    expect(ord2.status).toBe('delivered');

    // 再构造一个已超时未成团场次，验证定时巡检可同时完成第 1 位团员断点恢复与超时场次自动退款
    const [expiredSession] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW102EXP',
        siteAgentId: 0,
        productId: prod.id,
        specId: 'default',
        leaderUserId: u3.id,
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 20,
        status: 'open',
        expiresAt: '2020-01-01 00:00:00',
      })
      .returning();
    await ctx.db.insert(orders).values({
      orderNo: 'ORD-GB-W102-EXP',
      publicOrderNo: 'PUB-GB-W102-EXP',
      userId: u3.id,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认',
      quantity: 1,
      unitPrice: 20,
      totalAmount: 20,
      status: 'grouping',
      groupBuySessionId: expiredSession.id,
      contactEmail: u3.email,
      paymentMethod: 'balance',
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: expiredSession.id,
      userId: u3.id,
      orderNo: 'ORD-GB-W102-EXP',
      email: u3.email,
      paidAmount: 20,
      promoUsedAmount: 0,
      status: 'paid',
    });

    const maint = await runScheduledGroupBuyMaintenance(ctx.env);
    expect(maint.expiredSessions).toBe(1);
    expect(maint.refundedMembers).toBe(1);

    const [ord1Recovered] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'ORD-GB-W102-1'));
    expect(ord1Recovered.status).toBe('delivered');
    const [u3After] = await ctx.db.select().from(users).where(eq(users.id, u3.id));
    expect(u3After.balance).toBe(20);
  });

  it('4. 异步支付缺货补偿回补当次履约已占卡密，即使 priorCardClaims 为空也不遗留孤儿 sold 卡密', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({ email: 'async-w102@example.com', passwordHash: 'h', displayName: '异步买家', balance: 0 })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'async-prod-w102',
        title: 'W102 异步缺货测试商品',
        categoryId,
        basePrice: 30,
        deliveryType: 'auto',
        stockMode: 'cards',
      })
      .returning();

    const orderNo = 'ORD-W102-ASYNC-OOS';
    const intentNo = 'PAY-W102-ASYNC-OOS';
    const [orderRow] = await ctx.db
      .insert(orders)
      .values({
        orderNo,
        publicOrderNo: 'PUB-W102-ASYNC-OOS',
        paymentIntentNo: intentNo,
        userId: buyer.id,
        productId: prod.id,
        productTitle: prod.title,
        specId: 'default',
        specName: '标准版',
        quantity: 2,
        unitPrice: 30,
        totalAmount: 60,
        status: 'processing',
        contactEmail: buyer.email,
        paymentMethod: 'epay',
      })
      .returning();

    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: orderNo,
      siteAgentId: 0,
      userId: buyer.id,
      provider: 'epay',
      amountCny: 60,
      payAmount: 60,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: 'lease-w102-token',
      fulfillLeaseUntil: '2099-01-01 00:00:00',
      payloadJson: JSON.stringify({}),
      expiresAt: '2099-01-01 00:00:00',
    });

    const sealed = await sealScopedVaultCredential(
      ctx.env,
      INVENTORY_CREDENTIAL_SCOPE,
      'ASYNC-W102-ORPHAN-CARD'
    );
    const [claimedCard] = await ctx.db
      .insert(productCards)
      .values({
        productId: prod.id,
        ownerAgentId: 0,
        specId: 'default',
        cardContent: sealed,
        status: 'sold',
        orderNo,
        soldAt: '2026-12-15 00:00:00',
      })
      .returning();

    const lease: PaymentFulfillLease = { intentNo, token: 'lease-w102-token' };

    await compensateAsyncPostPayOutOfStock(ctx.env, ctx.db, {
      order: orderRow,
      qty: 2,
      totalAmount: 60,
      promoOutstanding: 0,
      priorCardClaims: [],
      lease,
      guard: undefined,
      renewLease: async () => undefined,
      reason: '第 2 张卡密并发抢空',
    });

    const [cardAfter] = await ctx.db.select().from(productCards).where(eq(productCards.id, claimedCard.id));
    expect(cardAfter.status).toBe('available');
    expect(cardAfter.orderNo).toBeNull();
    const [buyerAfter] = await ctx.db.select().from(users).where(eq(users.id, buyer.id));
    expect(buyerAfter.balance).toBe(60);
  });
});
