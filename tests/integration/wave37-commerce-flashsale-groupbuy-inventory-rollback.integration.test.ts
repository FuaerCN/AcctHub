import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  categories,
  categoryGroups,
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
import { approveRiskOrder } from '../../worker/domains/admin/admin.orders-cards.service';
import { prepareInventoryCredentials } from '../../worker/domains/catalog/inventory-credentials.repo';
import {
  fulfillBundleCardsAtomically,
  resolveBundleStockAndTitles,
} from '../../worker/domains/commerce/bundle.service';
import { runScheduledGroupBuyMaintenance } from '../../worker/domains/commerce/group-buy.fulfill.service';
import { postPaidOrderStock } from '../../worker/domains/fulfillment/fulfillment.repo';
import {
  balanceOrderFlashSaleKey,
  postBalanceOrderStock,
  readBalanceOrderStock,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import {
  balanceOrderActive,
  completeImmediateOrderAbort,
  orderDebitKey,
} from '../../worker/domains/orders/orders.wallet.repo';
import { claimFlashSaleWithCheckpointRepo } from '../../worker/domains/payment/payment.fulfill.repo';
import { fulfillPaidAsyncOrder } from '../../worker/domains/payment/payment.fulfillment';
import { paymentFulfillLeaseGuard } from '../../worker/domains/payment/payment.repo';
import { finishOrderRefund } from '../../worker/domains/refund/refund.repo';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import type { AppError } from '../../worker/infra/errors';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 37：标准 manual_stock/seats 库存与秒杀断点回补、组合套餐兼容、拼团缺货补货自动恢复与跨场次秒杀防穿透（子域 #2）', () => {
  let ctx: TestAppContext;
  let catId: number;
  let buyerId: number;
  let buyerEmail: string;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w37-grp', name: 'Wave37 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w37-cat', name: 'Wave37 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    catId = cat.id;

    buyerEmail = 'w37-buyer@example.com';
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        email: buyerEmail,
        displayName: 'Wave37 Buyer',
        passwordHash: 'hash',
        role: 'user',
        balance: 1000,
        promoBalance: 0,
      })
      .returning({ id: users.id });
    buyerId = buyer.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  it('1. 标准 manual_stock 与 seats 未交付已付订单退款回补库存与秒杀名额，且组合套餐完整支持 manual_stock 子商品', async () => {
    const [manualProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w37-manual-stock-prod',
        title: 'Wave37 标准手动库存秒杀品',
        basePrice: 80,
        stockMode: 'manual_stock',
        deliveryType: 'manual',
        manualStock: 4,
        salesCount: 1,
        flashSalePrice: 50,
        flashSaleLimit: 5,
        flashSaleSold: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 80 }]),
        isActive: 1,
      })
      .returning();

    const [seatProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w37-seat-manual-prod',
        title: 'Wave37 人工邀请车队席位品',
        basePrice: 40,
        stockMode: 'seats',
        deliveryType: 'manual',
        seatTotal: 5,
        seatUsed: 2,
        salesCount: 2,
        specsJson: JSON.stringify([{ id: 'std', name: '席位版', price: 40 }]),
        isActive: 1,
      })
      .returning();

    // 1A: manual_stock 未交付 paid 订单退款 -> manualStock +1 (4 -> 5), flashSaleSold -1 (1 -> 0), salesCount -1 (1 -> 0)
    const manualOrderNo = 'W37-ORD-MANUAL-STOCK-REF';
    const [manualOrder] = await ctx.db
      .insert(orders)
      .values({
        orderNo: manualOrderNo,
        userId: buyerId,
        productId: manualProd.id,
        productTitle: manualProd.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 50,
        totalAmount: 50,
        status: 'paid',
        paymentMethod: 'balance',
        contactEmail: buyerEmail,
        fulfillmentSource: 'local',
      })
      .returning();
    await ctx.db.insert(walletEvents).values({
      eventKey: balanceOrderFlashSaleKey(manualOrderNo),
      attemptId: 'tok-w37-fs',
      amount: 1,
    });
    const [manualRefund] = await ctx.db
      .insert(orderRefunds)
      .values({
        orderNo: manualOrderNo,
        operationId: 'op-w37-manual',
        siteAgentId: 0,
        mode: 'automatic',
        route: 'wallet',
        status: 'pending',
        provider: 'balance',
        originalPayment: manualOrderNo,
        currency: 'CNY',
        amount: 50,
        amountCny: 50,
      })
      .returning();

    await finishOrderRefund(ctx.env.DB, manualOrder, manualRefund);
    const afterManual = await ctx.db.select().from(products).where(eq(products.id, manualProd.id)).get();
    expect(afterManual).toMatchObject({ manualStock: 5, flashSaleSold: 0, salesCount: 0 });

    // 1B: seats 人工邀请未交付 paid 订单（quantity=2）退款 -> seatUsed -2 (2 -> 0), salesCount -2 (2 -> 0)
    const seatOrderNo = 'W37-ORD-SEAT-REF';
    const [seatOrder] = await ctx.db
      .insert(orders)
      .values({
        orderNo: seatOrderNo,
        userId: buyerId,
        productId: seatProd.id,
        productTitle: seatProd.title,
        specId: 'std',
        quantity: 2,
        unitPrice: 40,
        totalAmount: 80,
        status: 'paid',
        paymentMethod: 'balance',
        contactEmail: buyerEmail,
        fulfillmentSource: 'local',
      })
      .returning();
    const [seatRefund] = await ctx.db
      .insert(orderRefunds)
      .values({
        orderNo: seatOrderNo,
        operationId: 'op-w37-seat',
        siteAgentId: 0,
        mode: 'automatic',
        route: 'wallet',
        status: 'pending',
        provider: 'balance',
        originalPayment: seatOrderNo,
        currency: 'CNY',
        amount: 80,
        amountCny: 80,
      })
      .returning();

    await finishOrderRefund(ctx.env.DB, seatOrder, seatRefund);
    const afterSeat = await ctx.db.select().from(products).where(eq(products.id, seatProd.id)).get();
    expect(afterSeat).toMatchObject({ seatUsed: 0, salesCount: 0 });

    // 1C: 组合套餐包含标准 manual_stock 子商品时，实时库存折算与原子扣减均正常工作
    const [bundleProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w37-bundle-with-manual-stock',
        title: 'Wave37 含手动库存组合包',
        basePrice: 99,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '套餐版', price: 99 }]),
        isActive: 1,
      })
      .returning();
    const bundleRules = [{ product_id: manualProd.id, spec_id: 'std', quantity: 2, title: manualProd.title }];
    const stockInfo = await resolveBundleStockAndTitles(ctx.db, bundleRules, 0);
    expect(stockInfo.maxSets).toBe(2); // manualStock=5, 每套需 2 件 -> 最多 2 套

    const bundleRes = await fulfillBundleCardsAtomically(ctx.env, ctx.db, {
      orderNo: 'W37-ORD-BUNDLE-MS',
      bundleProductId: bundleProd.id,
      bundleOwnerAgentId: 0,
      bundleItems: bundleRules,
      quantity: 2,
      contactEmail: buyerEmail,
    });
    expect(bundleRes.ok).toBe(true);
    const afterBundleChild = await ctx.db.select().from(products).where(eq(products.id, manualProd.id)).get();
    expect(afterBundleChild?.manualStock).toBe(1); // 5 - 2*2 = 1
  });

  it('2. 余额订单即时中断（completeImmediateOrderAbort）与异步支付缺货补偿均原子回补本地库存断点并清理事件', async () => {
    // 2A: 即时余额订单已通过 postBalanceOrderStock 占用 2 个席位后触发 abort -> seatUsed/salesCount/flashSaleSold 全部回补且断点清除
    const [seatFlashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w37-abort-seat-prod',
        title: 'Wave37 余额中断回补席位品',
        basePrice: 30,
        stockMode: 'seats',
        seatTotal: 5,
        seatUsed: 1,
        salesCount: 1,
        flashSalePrice: 20,
        flashSaleLimit: 5,
        flashSaleSold: 2,
        specsJson: JSON.stringify([{ id: 'std', name: '标准席位', price: 30 }]),
        isActive: 1,
      })
      .returning();

    const abortOrderNo = 'W37-ORD-BAL-ABORT-SEATS';
    await ctx.db.insert(orders).values({
      orderNo: abortOrderNo,
      userId: buyerId,
      productId: seatFlashProd.id,
      productTitle: seatFlashProd.title,
      specId: 'std',
      quantity: 2,
      unitPrice: 20,
      totalAmount: 40,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: buyerEmail,
      fulfillmentSource: 'local',
    });
    await ctx.db.insert(walletEvents).values([
      { eventKey: orderDebitKey(abortOrderNo), attemptId: 'tok-debit', amount: -40 },
      { eventKey: balanceOrderFlashSaleKey(abortOrderNo), attemptId: 'tok-fs', amount: 2 },
    ]);
    const activeGuard = balanceOrderActive(ctx.db, abortOrderNo);
    const endSeat = await postBalanceOrderStock(ctx.db, abortOrderNo, {
      productId: seatFlashProd.id,
      quantity: 2,
      mode: 'seats',
      guard: activeGuard,
    });
    expect(endSeat).toBe(3); // 1 + 2 = 3

    await ctx.db.insert(walletEvents).values({
      eventKey: walletEventKey('order-abort-request', abortOrderNo),
      attemptId: 'tok-abort',
      amount: 0,
    });
    const aborted = await completeImmediateOrderAbort(ctx.db, abortOrderNo);
    expect(aborted).toBe(true);

    const afterAbortProd = await ctx.db
      .select()
      .from(products)
      .where(eq(products.id, seatFlashProd.id))
      .get();
    expect(afterAbortProd).toMatchObject({
      seatUsed: 1,
      salesCount: 1,
      flashSaleSold: 0,
    });
    expect(await readBalanceOrderStock(ctx.db, abortOrderNo)).toBeNull();

    // 2B: 异步支付订单已写入 $.fulfill_local_stock 与 $.fulfill_flash_sale_claimed 断点，恢复阶段遇到规格已失效触发缺货退款 -> 全量回补
    const [asyncManualProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w37-async-ckpt-manual',
        title: 'Wave37 异步断点回补手动品',
        basePrice: 60,
        stockMode: 'manual_stock',
        deliveryType: 'manual',
        manualStock: 5,
        salesCount: 0,
        flashSalePrice: 40,
        flashSaleLimit: 5,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'v2-spec', name: '新规格', price: 60 }]),
        isActive: 1,
      })
      .returning();

    const asyncOrderNo = 'W37-ORD-ASYNC-CKPT-ROLLBACK';
    const intentNo = 'PI-W37-ASYNC-CKPT';
    const leaseToken = 'lease-w37-ckpt-001';
    await ctx.db.insert(paymentIntents).values({
      intentNo,
      bizType: 'order',
      bizRef: asyncOrderNo,
      userId: buyerId,
      provider: 'stripe',
      providerTradeNo: 'ch_w37_ckpt',
      amountCny: 80,
      payAmount: 80,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: leaseToken,
      fulfillLeaseUntil: new Date(Date.now() + 120_000).toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      payloadJson: JSON.stringify({
        fulfillment: {
          specId: 'deleted-v1-spec',
          stockMode: 'manual_stock',
          deliveryType: 'manual',
          isFlashSale: true,
        },
      }),
    });
    await ctx.db.insert(orders).values({
      orderNo: asyncOrderNo,
      userId: buyerId,
      productId: asyncManualProd.id,
      productTitle: asyncManualProd.title,
      specId: 'deleted-v1-spec',
      quantity: 2,
      unitPrice: 40,
      totalAmount: 80,
      status: 'processing',
      paymentMethod: 'stripe',
      paymentIntentNo: intentNo,
      contactEmail: buyerEmail,
      fulfillmentSource: 'local',
    });

    const lease = { intentNo, token: leaseToken };
    const leaseGuard = paymentFulfillLeaseGuard(lease);
    if (!leaseGuard) throw new Error('expected lease guard');
    expect(
      await claimFlashSaleWithCheckpointRepo(ctx.db, { productId: asyncManualProd.id, qty: 2, lease })
    ).toBe(true);
    expect(
      await postPaidOrderStock(ctx.db, {
        intentNo,
        productId: asyncManualProd.id,
        quantity: 2,
        mode: 'manual',
        guard: leaseGuard,
      })
    ).toBe(1);

    const midAsyncProd = await ctx.db
      .select()
      .from(products)
      .where(eq(products.id, asyncManualProd.id))
      .get();
    expect(midAsyncProd).toMatchObject({ manualStock: 3, salesCount: 2, flashSaleSold: 2 });

    const latestIntent = await ctx.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, intentNo))
      .get();
    await fulfillPaidAsyncOrder(
      ctx.env,
      asyncOrderNo,
      JSON.parse(latestIntent?.payloadJson || '{}'),
      'https://shop.example.com',
      {
        allowProcessingRecovery: true,
        lease,
        renewLease: async () => undefined,
      }
    );

    const afterAsyncProd = await ctx.db
      .select()
      .from(products)
      .where(eq(products.id, asyncManualProd.id))
      .get();
    const afterAsyncOrder = await ctx.db.select().from(orders).where(eq(orders.orderNo, asyncOrderNo)).get();
    const afterIntent = await ctx.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, intentNo))
      .get();

    expect(afterAsyncOrder?.status).toBe('refunded');
    expect(afterAsyncProd).toMatchObject({ manualStock: 5, salesCount: 0, flashSaleSold: 0 });
    const parsedAfterPayload = JSON.parse(afterIntent?.payloadJson || '{}');
    expect(parsedAfterPayload).not.toHaveProperty('fulfill_local_stock');
    expect(parsedAfterPayload).not.toHaveProperty('fulfill_flash_sale_claimed');
  });

  it('3. 拼团满员高并发缺货（fulfillment_failed）在补货后由定时巡检自动发卡收敛，且与在途退款严格 CAS 互斥', async () => {
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w37-gb-restock-prod',
        title: 'Wave37 拼团补货恢复商品',
        basePrice: 100,
        stockMode: 'cards',
        deliveryType: 'auto',
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 55,
        groupBuyHours: 24,
        specsJson: JSON.stringify([{ id: 'std', name: '合租版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    const [joiner] = await ctx.db
      .insert(users)
      .values({
        email: 'w37-joiner@example.com',
        displayName: 'Wave37 Joiner',
        passwordHash: 'hash',
        role: 'user',
        balance: 200,
        promoBalance: 0,
      })
      .returning({ id: users.id });

    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW37RESTOCK',
        siteAgentId: 0,
        productId: gbProd.id,
        specId: 'std',
        leaderUserId: buyerId,
        leaderName: 'Wave37 Buyer',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 55,
        status: 'completed',
        completedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
      .returning();

    const leaderOrderNo = 'W37-ORD-GB-LEADER';
    const joinerOrderNo = 'W37-ORD-GB-JOINER-OOS';
    await ctx.db.insert(orders).values([
      {
        orderNo: leaderOrderNo,
        userId: buyerId,
        productId: gbProd.id,
        productTitle: gbProd.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 55,
        totalAmount: 55,
        status: 'delivered',
        paymentMethod: 'balance',
        contactEmail: buyerEmail,
        fulfillmentSource: 'local',
        groupBuySessionId: session.id,
      },
      {
        orderNo: joinerOrderNo,
        userId: joiner.id,
        productId: gbProd.id,
        productTitle: gbProd.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 55,
        totalAmount: 55,
        status: 'fulfillment_failed',
        upstreamError: '拼团成团发卡库存不足',
        paymentMethod: 'balance',
        contactEmail: 'w37-joiner@example.com',
        fulfillmentSource: 'local',
        groupBuySessionId: session.id,
      },
    ]);
    await ctx.db.insert(groupBuyMembers).values([
      {
        sessionId: session.id,
        userId: buyerId,
        orderNo: leaderOrderNo,
        email: buyerEmail,
        paidAmount: 55,
        promoUsedAmount: 0,
        status: 'fulfilled',
      },
      {
        sessionId: session.id,
        userId: joiner.id,
        orderNo: joinerOrderNo,
        email: 'w37-joiner@example.com',
        paidAmount: 55,
        promoUsedAmount: 0,
        status: 'paid',
      },
    ]);

    // 1) 未补货前定时巡检：保持 fulfillment_failed 不抖动
    await runScheduledGroupBuyMaintenance(ctx.env);
    expect((await ctx.db.select().from(orders).where(eq(orders.orderNo, joinerOrderNo)).get())?.status).toBe(
      'fulfillment_failed'
    );

    // 2) 商户补入 1 张新真实卡密，但此时存在在途退款记录（pending） -> 定时巡检必须互斥跳过
    const prepared = await prepareInventoryCredentials(ctx.env, gbProd.id, ['REAL-W37-GB-RESTOCK-888']);
    await ctx.db.insert(productCards).values({
      ownerAgentId: 0,
      productId: gbProd.id,
      specId: 'std',
      cardContent: prepared.rows[0].content,
      credentialFingerprint: prepared.rows[0].fingerprint,
      status: 'available',
    });
    await ctx.db.insert(orderRefunds).values({
      orderNo: joinerOrderNo,
      operationId: 'op-w37-gb-inflight',
      siteAgentId: 0,
      mode: 'manual',
      route: 'original_payment',
      status: 'pending',
      provider: 'stripe',
      originalPayment: 'ch_w37_gb_1',
      currency: 'CNY',
      amount: 55,
      amountCny: 55,
    });

    await runScheduledGroupBuyMaintenance(ctx.env);
    expect((await ctx.db.select().from(orders).where(eq(orders.orderNo, joinerOrderNo)).get())?.status).toBe(
      'fulfillment_failed'
    );

    // 3) 退款尝试失败取消（status = 'failed'）后，下一轮定时巡检自动发卡并收敛团员为 fulfilled
    await ctx.db
      .update(orderRefunds)
      .set({ status: 'failed' })
      .where(eq(orderRefunds.orderNo, joinerOrderNo));

    await runScheduledGroupBuyMaintenance(ctx.env);
    const healedOrder = await ctx.db.select().from(orders).where(eq(orders.orderNo, joinerOrderNo)).get();
    const healedMember = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.orderNo, joinerOrderNo))
      .get();
    expect(healedOrder?.status).toBe('delivered');
    expect(healedMember?.status).toBe('fulfilled');
    expect(await readDeliveryPayload(ctx.env, joinerOrderNo, healedOrder?.deliveredPayload || '')).toBe(
      'REAL-W37-GB-RESTOCK-888'
    );
  });

  it('4. 管理端风控放行/补单应拦截已切换场次的旧秒杀单，严防跨期侵占新一轮秒杀限量名额', async () => {
    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w37-rotated-flash-prod',
        title: 'Wave37 跨场次秒杀防穿透商品',
        basePrice: 100,
        stockMode: 'manual_stock',
        deliveryType: 'auto',
        manualStock: 10,
        flashSalePrice: 79,
        flashSaleStartAt: '2026-12-13T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    const staleOrderNo = 'W37-ORD-ROTATED-FLASH';
    const staleIntentNo = 'PI-W37-ROTATED-FLASH';
    await ctx.db.insert(paymentIntents).values({
      intentNo: staleIntentNo,
      bizType: 'order',
      bizRef: staleOrderNo,
      userId: buyerId,
      provider: 'stripe',
      providerTradeNo: 'ch_w37_stale',
      amountCny: 19.9,
      payAmount: 19.9,
      currency: 'CNY',
      status: 'paid',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      payloadJson: JSON.stringify({
        fulfillment: {
          specId: 'std',
          stockMode: 'manual_stock',
          deliveryType: 'auto',
          isFlashSale: true,
          flashSaleStartAt: '2026-01-01T00:00:00Z',
        },
      }),
    });
    await ctx.db.insert(orders).values({
      orderNo: staleOrderNo,
      userId: buyerId,
      productId: flashProd.id,
      productTitle: flashProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 19.9,
      totalAmount: 19.9,
      status: 'risk_review',
      paymentMethod: 'stripe',
      paymentIntentNo: staleIntentNo,
      contactEmail: buyerEmail,
      fulfillmentSource: 'local',
    });

    await expect(
      approveRiskOrder(
        ctx.env,
        {
          actorUserId: 1,
          actorEmail: 'admin@accthub.local',
          actorRole: 'admin',
          ip: '127.0.0.1',
          userAgent: 'vitest',
        },
        staleOrderNo,
        'https://shop.example.com'
      )
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' } satisfies Partial<AppError>);

    const afterProd = await ctx.db.select().from(products).where(eq(products.id, flashProd.id)).get();
    const afterOrder = await ctx.db.select().from(orders).where(eq(orders.orderNo, staleOrderNo)).get();
    expect(afterProd?.flashSaleSold).toBe(0);
    expect(afterOrder?.status).toBe('risk_review');
  });
});
