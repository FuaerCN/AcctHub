import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrderWarrantyStatus } from '../../shared/domain/warranty';
import type { ProductRow } from '../../worker/db/schema/index';
import {
  categories,
  categoryGroups,
  coupons,
  orders,
  products,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { refundGroupBuyMemberAtomicallyRepo } from '../../worker/domains/commerce/group-buy.refund.repo';
import {
  claimDirectOrderCoupon,
  claimImmediateOrderFlashSaleRepo,
  clearBalanceOrderStock,
  postBalanceOrderStock,
  readBalanceOrderStock,
  rollbackDirectOrderCoupon,
  rollbackImmediateOrderFlashSaleRepo,
  rollbackLocalOrderStockCheckpointRepo,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { executeInstantRetailOrder } from '../../worker/domains/orders/orders.instant';
import { finalizeProcessingOrderCas } from '../../worker/domains/orders/orders.repo';
import { balanceOrderCouponKey, directOrderCouponKey } from '../../worker/domains/orders/orders.wallet.repo';
import type { TenantContext } from '../../worker/env';
import * as credentialStorage from '../../worker/infra/credential-storage';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 110：拼团与秒杀高并发库存回补（非余额即时单库存断点、CAS 失配原子回滚与 refunded 断点防误删）', () => {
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
  const noWarranty: OrderWarrantyStatus = {
    warranty_type: 'none',
    warranty_days: 0,
    warranty_summary: '',
    in_warranty: false,
    status: 'none',
    badge_label: '无质保',
    expires_at: null,
    remaining_days: null,
  };

  beforeEach(async () => {
    ctx = await createTestApp();
    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'grp-w110', name: 'W110 分类组' })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ slug: 'cat-w110', name: 'W110 分类', groupId: grp.id })
      .returning();
    catId = cat.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 并发退款将订单推进为 refunded 后，finalizeProcessingOrderCas 中的 clearBalanceOrderStock 默认绝不提前删除库存/秒杀/优惠券断点，回滚后 100% 归零', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w110-refund-guard',
        title: 'W110 手动库存秒杀商品',
        categoryId: catId,
        basePrice: 50,
        stockMode: 'manual',
        deliveryType: 'manual',
        manualStock: 10,
        salesCount: 0,
        flashSalePrice: 25,
        flashSaleStartAt: flashStart,
        flashSaleEndAt: flashEnd,
        flashSaleLimit: 5,
        flashSaleSold: 0,
      })
      .returning();

    const [coupon] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W110REFUND',
        name: 'W110 退款防误删测试券',
        discountType: 'fixed',
        discountValue: 5,
        minOrderAmount: 0,
        maxUses: 10,
        usedCount: 0,
        isActive: 1,
      })
      .returning();

    const orderNo = 'ORD-W110-REFUND-GUARD-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W110-01',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 25,
      totalAmount: 45,
      contactEmail: 'w110-a@example.com',
      paymentMethod: 'demo_instant',
      status: 'processing',
    });

    // 非余额即时单：抢占优惠券、秒杀额度、本地手动库存断点
    expect(await claimDirectOrderCoupon(ctx.db, orderNo, coupon.id)).toBe(true);
    expect(
      await claimImmediateOrderFlashSaleRepo(ctx.db, orderNo, {
        productId: prod.id,
        quantity: 2,
        expectedFlashSaleStartAt: flashStart,
        expectedFlashSaleEndAt: flashEnd,
      })
    ).toBe(true);
    expect(
      await postBalanceOrderStock(ctx.db, orderNo, {
        productId: prod.id,
        quantity: 2,
        mode: 'manual',
      })
    ).toBe(1);

    // 模拟并发退单先将订单改为 refunded
    await ctx.db.update(orders).set({ status: 'refunded' }).where(eq(orders.orderNo, orderNo));

    // 迟到的 finalizeProcessingOrderCas 携带 clearStock: true 执行：CAS 必失配且不会误删断点
    const casRes = await finalizeProcessingOrderCas(
      ctx.db,
      orderNo,
      { status: 'delivered', deliveredPayload: 'enc-dummy' },
      { clearStock: true }
    );
    expect(casRes.updated).toBe(false);
    expect(casRes.current?.status).toBe('refunded');

    // 验证断点完整保留
    expect(await readBalanceOrderStock(ctx.db, orderNo)).toEqual({ mode: 'manual', endSeat: 1 });

    // 执行补偿回滚，验证手动库存、销量、秒杀已售与优惠券使用次数全部精确回补
    await rollbackLocalOrderStockCheckpointRepo(ctx.db, {
      orderNo,
      productId: prod.id,
      quantity: 2,
      allowRefunded: true,
    });
    await rollbackImmediateOrderFlashSaleRepo(ctx.db, orderNo, prod.id);
    await rollbackDirectOrderCoupon(ctx.db, orderNo);

    const prodAfter = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    const couponAfter = await ctx.db.select().from(coupons).where(eq(coupons.id, coupon.id)).get();
    expect(prodAfter?.manualStock).toBe(10);
    expect(prodAfter?.salesCount).toBe(0);
    expect(prodAfter?.flashSaleSold).toBe(0);
    expect(couponAfter?.usedCount).toBe(0);
    expect(await readBalanceOrderStock(ctx.db, orderNo)).toBeNull();
  });

  it('2. 非余额即时单（demo_instant）正常成交车队席位+秒杀后自动通过 postLocalStock 扣库并由 clearStock 清理检查点', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w110-seats-ok',
        title: 'W110 车队席位秒杀商品',
        categoryId: catId,
        basePrice: 30,
        stockMode: 'seats',
        deliveryType: 'auto',
        seatTotal: 5,
        seatUsed: 0,
        salesCount: 0,
        flashSalePrice: 19.9,
        flashSaleStartAt: flashStart,
        flashSaleEndAt: flashEnd,
        flashSaleLimit: 3,
        flashSaleSold: 0,
      })
      .returning();

    const orderNo = 'ORD-W110-SEATS-OK-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W110-02',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 19.9,
      totalAmount: 19.9,
      contactEmail: 'w110-b@example.com',
      paymentMethod: 'demo_instant',
      status: 'processing',
    });

    const spec = { id: 'default', name: '默认规格', price: 30, cost_price: 10 };
    const result = await executeInstantRetailOrder(ctx.env, ctx.db, {
      tenant: mainTenant,
      tenantAgentId: null,
      currentSiteAgentId: 0,
      user: null,
      orderNo,
      publicNo: 'PUB-W110-02',
      reqOrigin: 'https://accthub.test',
      buyerIp: '198.51.100.10',
      email: 'w110-b@example.com',
      paymentMethod: 'demo_instant',
      product: prod as ProductRow,
      specs: [spec],
      selectedSpec: spec,
      effectiveProductTitle: prod.title,
      qty: 1,
      unitPrice: 19.9,
      totalAmount: 19.9,
      discountAmount: 0,
      promoUsedAmount: 0,
      couponIdClaimed: null,
      buyerAgentForWholesale: null,
      stockMode: 'seats',
      deliveryType: 'auto',
      availability: {
        localCardAvail: 5,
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
      orderWarranty: noWarranty,
    });

    expect(result.order.status).toBe('delivered');
    const prodAfter = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    expect(prodAfter?.seatUsed).toBe(1);
    expect(prodAfter?.salesCount).toBe(1);
    expect(prodAfter?.flashSaleSold).toBe(1);
    // 交付成功后本地库存检查点已被 clearStock: true 清理，无孤儿事件残留
    expect(await readBalanceOrderStock(ctx.db, orderNo)).toBeNull();
  });

  it('3. 非余额即时单在履约后、终态 CAS 前被并发退单为 refunded：拒绝返回 200 并 100% 回补手动库存、销量、秒杀名额与优惠券', async () => {
    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w110-cas-race',
        title: 'W110 并发竞态手动库存秒杀',
        categoryId: catId,
        basePrice: 40,
        stockMode: 'manual',
        deliveryType: 'manual',
        manualStock: 8,
        salesCount: 0,
        flashSalePrice: 20,
        flashSaleStartAt: flashStart,
        flashSaleEndAt: flashEnd,
        flashSaleLimit: 4,
        flashSaleSold: 0,
      })
      .returning();

    const [coupon] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W110RACE',
        name: 'W110 并发竞态测试券',
        discountType: 'fixed',
        discountValue: 5,
        minOrderAmount: 0,
        maxUses: 5,
        usedCount: 0,
        isActive: 1,
      })
      .returning();

    const orderNo = 'ORD-W110-CAS-RACE-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W110-03',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认规格',
      quantity: 2,
      unitPrice: 20,
      totalAmount: 35,
      contactEmail: 'w110-c@example.com',
      paymentMethod: 'demo_instant',
      status: 'processing',
    });

    // 在履约扣库完成后、finalizeProcessingOrderCas 执行前注入并发退单竞争
    const origSeal = credentialStorage.sealDeliveryPayload;
    vi.spyOn(credentialStorage, 'sealDeliveryPayload').mockImplementation(async (env, ono, payload) => {
      if (ono === orderNo) {
        await ctx.db.update(orders).set({ status: 'refunded' }).where(eq(orders.orderNo, orderNo));
      }
      return origSeal(env, ono, payload);
    });

    const spec = { id: 'default', name: '默认规格', price: 40, cost_price: 15 };
    await expect(
      executeInstantRetailOrder(ctx.env, ctx.db, {
        tenant: mainTenant,
        tenantAgentId: null,
        currentSiteAgentId: 0,
        user: null,
        orderNo,
        publicNo: 'PUB-W110-03',
        reqOrigin: 'https://accthub.test',
        buyerIp: '198.51.100.11',
        email: 'w110-c@example.com',
        paymentMethod: 'demo_instant',
        product: prod as ProductRow,
        specs: [spec],
        selectedSpec: spec,
        effectiveProductTitle: prod.title,
        qty: 2,
        unitPrice: 20,
        totalAmount: 35,
        discountAmount: 5,
        promoUsedAmount: 0,
        couponIdClaimed: coupon.id,
        buyerAgentForWholesale: null,
        stockMode: 'manual',
        deliveryType: 'manual',
        availability: {
          localCardAvail: 8,
          hasHealthyUpstream: false,
          forceUpstreamOnly: false,
          available: true,
        },
        commerce: {
          bundleItems: [],
          isFlashSaleActive: true,
          flashSalePrice: 20,
          groupBuyUnitPrice: null,
          selectedCardId: null,
          cardSelectFee: 0,
        },
        orderWarranty: noWarranty,
      })
    ).rejects.toMatchObject({ status: 409, message: '履约失败，已自动取消扣款' });

    const prodAfter = await ctx.db.select().from(products).where(eq(products.id, prod.id)).get();
    const couponAfter = await ctx.db.select().from(coupons).where(eq(coupons.id, coupon.id)).get();
    const directCouponEvt = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, directOrderCouponKey(orderNo)))
      .get();

    expect(prodAfter?.manualStock).toBe(8);
    expect(prodAfter?.salesCount).toBe(0);
    expect(prodAfter?.flashSaleSold).toBe(0);
    expect(couponAfter?.usedCount).toBe(0);
    expect(directCouponEvt).toBeUndefined();
    expect(await readBalanceOrderStock(ctx.db, orderNo)).toBeNull();
  });

  it('4. 拼团退款 refundGroupBuyMemberOrderRepo 显式传 allowRefunded: true，原子退还余额/优惠券并彻底清理残留断点', async () => {
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: 'w110-gb@example.com',
        passwordHash: 'hash',
        displayName: 'W110拼团买家',
        balance: 0,
      })
      .returning();

    const [prod] = await ctx.db
      .insert(products)
      .values({
        slug: 'prod-w110-gb-refund',
        title: 'W110 拼团退款商品',
        categoryId: catId,
        basePrice: 60,
        stockMode: 'cards',
        deliveryType: 'auto',
      })
      .returning();

    const [coupon] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W110GB',
        name: 'W110 拼团退款测试券',
        discountType: 'fixed',
        discountValue: 10,
        minOrderAmount: 0,
        maxUses: 5,
        usedCount: 1,
        isActive: 1,
      })
      .returning();

    const orderNo = 'ORD-W110-GB-REFUND-01';
    await ctx.db.insert(orders).values({
      orderNo,
      publicOrderNo: 'PUB-W110-04',
      userId: buyer.id,
      productId: prod.id,
      productTitle: prod.title,
      specId: 'default',
      specName: '默认规格',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      contactEmail: buyer.email,
      paymentMethod: 'balance',
      couponCode: coupon.code,
      status: 'grouping',
    });

    await ctx.db.insert(walletEvents).values({
      eventKey: balanceOrderCouponKey(orderNo),
      attemptId: 'w110-gb-coupon-attempt',
      amount: coupon.id,
    });

    const res = await refundGroupBuyMemberAtomicallyRepo(ctx.db, {
      orderNo,
      userId: buyer.id,
      cashAmount: 50,
      promoAmount: 0,
      note: '拼团超时未成团自动退款',
      couponRollback: { kind: 'balance_order' },
    });
    expect(res.applied).toBe(true);

    const ordAfter = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo)).get();
    const buyerAfter = await ctx.db.select().from(users).where(eq(users.id, buyer.id)).get();
    const couponAfter = await ctx.db.select().from(coupons).where(eq(coupons.id, coupon.id)).get();
    const couponEvtAfter = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderCouponKey(orderNo)))
      .get();

    expect(ordAfter?.status).toBe('refunded');
    expect(Number(buyerAfter?.balance)).toBe(50);
    expect(couponAfter?.usedCount).toBe(0);
    expect(couponEvtAfter).toBeUndefined();

    // 直接验证 clearBalanceOrderStock({ allowRefunded: true }) 可清理已退单残留事件
    await ctx.db.insert(walletEvents).values({
      eventKey: balanceOrderCouponKey(orderNo),
      attemptId: 'w110-extra',
      amount: coupon.id,
    });
    await clearBalanceOrderStock(ctx.db, orderNo, { allowRefunded: true });
    const cleared = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderCouponKey(orderNo)))
      .get();
    expect(cleared).toBeUndefined();
  });
});
