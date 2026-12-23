import { eq, sql } from 'drizzle-orm';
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
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { reconcileUnrefundableExpiredMemberRepo } from '../../worker/domains/commerce/group-buy.refund.repo';
import {
  getPublicGroupBuyByCode,
  listProductOpenGroupBuys,
  validateGroupBuyCheckout,
} from '../../worker/domains/commerce/group-buy.service';
import { balanceOrderCouponKey } from '../../worker/domains/orders/orders.wallet.repo';
import {
  rollbackFlashSaleWithCheckpointRepo,
  rollbackPaidOrderStockWithCheckpointRepo,
} from '../../worker/domains/payment/payment.fulfill.repo';
import { compensateAsyncPostPayOutOfStock } from '../../worker/domains/payment/payment.fulfillment-compensation';
import { paymentFulfillLeaseGuard } from '../../worker/domains/payment/payment.repo';
import {
  buildRefundInventoryRollbackSteps,
  prepareRefundInventoryRollbackPlan,
} from '../../worker/domains/refund/refund-inventory.repo';
import type { TenantContext } from '../../worker/env';
import * as securityInfra from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 118：拼团与秒杀高并发库存回补（未交付退款销量回减、0人幽灵团隔离、超时收敛并发守卫与秒杀回补边缘缓存失效）', () => {
  let ctx: TestAppContext;
  let catId: number;
  const flashStart = '2026-01-01 00:00:00';
  const flashEnd = '2099-12-31 23:59:59';
  const mainTenant: TenantContext = {
    isSubAgent: false,
    agentId: null,
    ownerUserId: null,
    slug: null,
    brandName: null,
    brandTagline: null,
    supportLabel: null,
    supportUrl: null,
    supportNote: null,
    announcementBanner: null,
    markupPercent: 0,
    commissionRate: 0,
    resolvedVia: 'main',
  };

  beforeEach(async () => {
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w118', name: 'W118 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w118', name: 'W118 分类', groupId: grp.id })
      .returning();
    catId = cat.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 未交付 paid 人工库存与拼车席位订单退款时，原子回补库存/席位的同时同步回减 salesCount 且不低于 0', async () => {
    const [manualProd] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w118-manual-refund',
        title: 'W118 人工库存商品',
        categoryId: catId,
        basePrice: 30,
        stockMode: 'manual_stock',
        deliveryType: 'manual',
        manualStock: 7,
        salesCount: 3,
      })
      .returning();

    const [seatProd] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w118-seat-refund',
        title: 'W118 拼车席位商品',
        categoryId: catId,
        basePrice: 20,
        stockMode: 'seats',
        deliveryType: 'manual',
        seatTotal: 5,
        seatUsed: 2,
        salesCount: 1,
      })
      .returning();

    const [manualOrder] = await ctx.db
      .insert(orders)
      .values({
        orderNo: 'ORD-W118-MANUAL-01',
        publicOrderNo: 'PUB-W118-MANUAL-01',
        contactEmail: 'manual@example.com',
        productId: manualProd.id,
        productTitle: manualProd.title,
        quantity: 3,
        unitPrice: 30,
        totalAmount: 90,
        status: 'paid',
        paymentMethod: 'balance',
      })
      .returning();

    const [seatOrder] = await ctx.db
      .insert(orders)
      .values({
        orderNo: 'ORD-W118-SEAT-01',
        publicOrderNo: 'PUB-W118-SEAT-01',
        contactEmail: 'seat@example.com',
        productId: seatProd.id,
        productTitle: seatProd.title,
        quantity: 2,
        unitPrice: 20,
        totalAmount: 40,
        status: 'paid',
        paymentMethod: 'balance',
      })
      .returning();

    const manualPlan = await prepareRefundInventoryRollbackPlan(ctx.db, manualOrder);
    expect(manualPlan.restoreManualStockQty).toBe(3);
    const manualSteps = buildRefundInventoryRollbackSteps(ctx.db, manualOrder, manualPlan, sql`1 = 1`);
    const manualBatch = manualSteps.map((s) => ('statement' in s ? s.statement : s));
    await ctx.db.batch(manualBatch as [(typeof manualBatch)[0], ...typeof manualBatch]);

    const seatPlan = await prepareRefundInventoryRollbackPlan(ctx.db, seatOrder);
    expect(seatPlan.restoreManualStockQty).toBe(2);
    const seatSteps = buildRefundInventoryRollbackSteps(ctx.db, seatOrder, seatPlan, sql`1 = 1`);
    const seatBatch = seatSteps.map((s) => ('statement' in s ? s.statement : s));
    await ctx.db.batch(seatBatch as [(typeof seatBatch)[0], ...typeof seatBatch]);

    const manualAfter = await ctx.db
      .select({ manualStock: products.manualStock, salesCount: products.salesCount })
      .from(products)
      .where(eq(products.id, manualProd.id))
      .get();
    expect(manualAfter).toEqual({ manualStock: 10, salesCount: 0 });

    const seatAfter = await ctx.db
      .select({ seatUsed: products.seatUsed, salesCount: products.salesCount })
      .from(products)
      .where(eq(products.id, seatProd.id))
      .get();
    expect(seatAfter).toEqual({ seatUsed: 0, salesCount: 0 });
  });

  it('2. currentSize = 0 的残余幽灵拼团场次对前台列表不可见，且按团号查询与参团校验均拒绝', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        displayName: 'w118_gb_buyer',
        email: 'w118_gb_buyer@example.com',
        passwordHash: 'hash',
        role: 'user',
        balance: 100,
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w118-group-buy',
        title: 'W118 拼团商品',
        categoryId: catId,
        basePrice: 60,
        stockMode: 'cards',
        deliveryType: 'card',
        groupBuyEnabled: 1,
        groupBuySize: 3,
        groupBuyPrice: 40,
      })
      .returning();

    const [ghost] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBGHOST0',
        siteAgentId: 0,
        productId: prod.id,
        specId: '',
        requiredSize: 3,
        currentSize: 0,
        groupPrice: 40,
        leaderUserId: buyer.id,
        status: 'open',
        expiresAt: flashEnd,
      })
      .returning();

    const [active] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBALIVE1',
        siteAgentId: 0,
        productId: prod.id,
        specId: '',
        requiredSize: 3,
        currentSize: 1,
        groupPrice: 40,
        leaderUserId: buyer.id,
        status: 'open',
        expiresAt: flashEnd,
      })
      .returning();

    const listed = await listProductOpenGroupBuys(ctx.env, mainTenant, String(prod.id));
    expect(listed.sessions.map((s) => s.code)).toEqual([active.code]);

    await expect(getPublicGroupBuyByCode(ctx.env, mainTenant, ghost.code)).rejects.toThrow(
      '拼团场次不存在或已失效'
    );
    await expect(getPublicGroupBuyByCode(ctx.env, mainTenant, active.code)).resolves.toMatchObject({
      session: { code: active.code, current_size: 1 },
    });

    await expect(
      validateGroupBuyCheckout(ctx.db, {
        siteAgentId: 0,
        product: prod,
        specId: '',
        qty: 1,
        user: {
          id: buyer.id + 999,
          display_name: 'joiner',
          email: 'joiner@example.com',
          role: 'user',
          site_agent_id: 0,
          balance: 100,
          promo_balance: 0,
          total_recharged: 0,
        },
        mode: 'join',
        code: ghost.code,
      })
    ).rejects.toThrow('未找到该拼团场次');
  });

  it('3. reconcileUnrefundableExpiredMemberRepo 在订单并发脱离 processing/grouping 时绝不重复回扣优惠券与清除断点', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w118-reconcile',
        title: 'W118 超时收敛并发守卫商品',
        categoryId: catId,
        basePrice: 50,
        stockMode: 'cards',
        deliveryType: 'card',
      })
      .returning();

    const [coupon] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W118GUARD',
        name: 'W118 并发守卫券',
        discountType: 'fixed',
        discountValue: 5,
        minOrderAmount: 0,
        maxUses: 10,
        usedCount: 2,
        isActive: 1,
      })
      .returning();

    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBRACE01',
        siteAgentId: 0,
        productId: prod.id,
        specId: '',
        requiredSize: 2,
        currentSize: 1,
        groupPrice: 40,
        leaderUserId: 999991,
        status: 'expired_refunded',
        expiresAt: '2026-01-01 00:00:00',
      })
      .returning();

    const orderNo = 'ORD-W118-RACE-01';
    const intentNo = 'PI-W118-RACE-01';
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizRef: orderNo,
      provider: 'stripe',
      amountCny: 40,
      payAmount: 40,
      status: 'paid',
      expiresAt: flashEnd,
      payloadJson: JSON.stringify({ fulfill_coupon_id: coupon.id }),
    });
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W118-RACE-01',
      contactEmail: 'deleted@example.com',
      userId: 999991,
      productId: prod.id,
      productTitle: prod.title,
      quantity: 1,
      unitPrice: 40,
      totalAmount: 40,
      status: 'grouping',
      paymentMethod: 'balance',
      paymentIntentNo: intentNo,
    });
    const [member] = await ctx.db
      .insert(groupBuyMembers)
      .values({
        sessionId: session.id,
        orderNo,
        userId: 999991,
        status: 'paid',
      })
      .returning();
    const balKey = balanceOrderCouponKey(orderNo);
    await ctx.db.insert(walletEvents).values({
      eventKey: balKey,
      attemptId: 'att-w118-race',
      amount: coupon.id,
    });

    // 在 reconcile 读取 grouping 快照之后、提交 batch 之前，模拟并发履约已将订单推进为 delivered
    const origBatch = ctx.db.batch.bind(ctx.db);
    let flipped = false;
    const raceDb = new Proxy(ctx.db, {
      get(target, prop, receiver) {
        if (prop === 'batch') {
          return async (statements: Parameters<typeof ctx.db.batch>[0]) => {
            if (!flipped) {
              flipped = true;
              await target.update(orders).set({ status: 'delivered' }).where(eq(orders.orderNo, orderNo));
            }
            return origBatch(statements);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await reconcileUnrefundableExpiredMemberRepo(raceDb, {
      memberId: member.id,
      orderNo,
      userId: 999991,
      reason: '超时未成团且用户已注销',
    });

    const couponAfter = await ctx.db
      .select({ usedCount: coupons.usedCount })
      .from(coupons)
      .where(eq(coupons.id, coupon.id))
      .get();
    const evtAfter = await ctx.db
      .select({ key: walletEvents.eventKey })
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balKey))
      .get();
    const intentAfter = await ctx.db
      .select({ payloadJson: paymentIntents.payloadJson })
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, intentNo))
      .get();
    const memberAfter = await ctx.db
      .select({ status: groupBuyMembers.status })
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.id, member.id))
      .get();

    expect(couponAfter?.usedCount).toBe(2);
    expect(evtAfter?.key).toBe(balKey);
    expect(JSON.parse(intentAfter?.payloadJson || '{}').fulfill_coupon_id).toBe(coupon.id);
    expect(memberAfter?.status).toBe('paid');
  });

  it('4. 异步缺货补偿仅回滚秒杀/本地库存断点（无卡密与组合包）时，仍准确触发 catalog 边缘缓存失效且二次调用幂等', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        displayName: 'w118_flash_buyer',
        email: 'w118_flash_buyer@example.com',
        passwordHash: 'hash',
        role: 'user',
        balance: 0,
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w118-flash-cache',
        title: 'W118 秒杀人工库存商品',
        categoryId: catId,
        basePrice: 80,
        stockMode: 'manual',
        deliveryType: 'manual',
        manualStock: 0,
        salesCount: 2,
        flashSalePrice: 39,
        flashSaleStartAt: flashStart,
        flashSaleEndAt: flashEnd,
        flashSaleLimit: 2,
        flashSaleSold: 2,
      })
      .returning();

    const orderNo = 'ORD-W118-FLASH-CACHE-01';
    const intentNo = 'PI-W118-FLASH-CACHE-01';
    const lease = { intentNo, token: 'lease-token-w118' };
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizRef: orderNo,
      provider: 'stripe',
      amountCny: 78,
      payAmount: 78,
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: lease.token,
      fulfillLeaseUntil: flashEnd,
      expiresAt: flashEnd,
      payloadJson: JSON.stringify({
        fulfill_flash_sale_claimed: 2,
        fulfill_flash_sale_start_at: flashStart,
        fulfill_flash_sale_end_at: flashEnd,
        fulfill_local_stock: 1,
      }),
    });
    const [order] = await ctx.db
      .insert(orders)
      .values({
        orderNo,
        publicOrderNo: 'PUB-W118-FLASH-CACHE-01',
        contactEmail: buyer.email,
        userId: buyer.id,
        productId: prod.id,
        productTitle: prod.title,
        quantity: 2,
        unitPrice: 39,
        totalAmount: 78,
        status: 'processing',
        paymentMethod: 'stripe',
        paymentIntentNo: intentNo,
      })
      .returning();

    const bumpSpy = vi.spyOn(securityInfra, 'bumpEdgeCacheVersion');
    await compensateAsyncPostPayOutOfStock(ctx.env, ctx.db, {
      order,
      qty: 2,
      totalAmount: 78,
      promoOutstanding: 0,
      priorCardClaims: [],
      lease,
      guard: paymentFulfillLeaseGuard(lease),
      renewLease: async () => undefined,
      reason: '人工复核库存不足',
    });

    const prodAfter = await ctx.db
      .select({
        flashSaleSold: products.flashSaleSold,
        manualStock: products.manualStock,
        salesCount: products.salesCount,
      })
      .from(products)
      .where(eq(products.id, prod.id))
      .get();
    expect(prodAfter).toEqual({ flashSaleSold: 0, manualStock: 2, salesCount: 0 });
    expect(bumpSpy).toHaveBeenCalledWith({ scope: 'catalog' });

    // 二次调用回滚断点返回 false，严防重复回减
    expect(await rollbackFlashSaleWithCheckpointRepo(ctx.db, { productId: prod.id, lease })).toBe(false);
    expect(
      await rollbackPaidOrderStockWithCheckpointRepo(ctx.db, { productId: prod.id, qty: 2, lease })
    ).toBe(false);
  });
});
