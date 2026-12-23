import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  categories,
  categoryGroups,
  coupons,
  groupBuyMembers,
  groupBuySessions,
  orderRefunds,
  orders,
  outboundWebhooks,
  paymentIntents,
  productCards,
  products,
  siteSettings,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { approveRiskOrder } from '../../worker/domains/admin/admin.orders-cards.service';
import { mapAgentRow, mapAuthUserRow } from '../../worker/domains/auth/auth.repo';
import { issueAuthSession } from '../../worker/domains/auth/auth.session';
import { prepareInventoryCredentials } from '../../worker/domains/catalog/inventory-credentials.repo';
import { fulfillBundleCardsAtomically } from '../../worker/domains/commerce/bundle.service';
import {
  claimBundleChildManualWithSnapshotRepo,
  claimBundleChildSeatWithSnapshotRepo,
  initBundleOrderClaimsRepo,
  readBundleOrderClaimsRepo,
} from '../../worker/domains/commerce/bundle-claims.repo';
import { listSelectableCardsPublic } from '../../worker/domains/commerce/card-selection.service';
import { runScheduledGroupBuyMaintenance } from '../../worker/domains/commerce/group-buy.fulfill.service';
import { commitPaidGroupBuyOrder } from '../../worker/domains/commerce/group-buy.service';
import { claimSingleCardAtomic } from '../../worker/domains/fulfillment/fulfillment.repo';
import {
  balanceOrderRiskFlashSaleKey,
  balanceOrderRiskSelectedCardKey,
  postBalanceOrderStock,
  readBalanceOrderStock,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { recoverExpiredBalanceOrders } from '../../worker/domains/orders/orders.balance-recovery.service';
import { createRetailOrder } from '../../worker/domains/orders/orders.service';
import { orderDebitKey } from '../../worker/domains/orders/orders.wallet.repo';
import { fulfillPaidAsyncOrder } from '../../worker/domains/payment/payment.fulfillment';
import { retryAgentOrderFunding } from '../../worker/domains/payment/tenant-payment.service';
import { finishOrderRefund } from '../../worker/domains/refund/refund.repo';
import type { TenantContext } from '../../worker/env';
import {
  outboundWebhookSecretScope,
  readDeliveryPayload,
  sealScopedVaultCredential,
} from '../../worker/infra/credential-storage';
import type { AppError } from '../../worker/infra/errors';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

const MAIN_TENANT: TenantContext = {
  isSubAgent: false,
  agentId: null,
  ownerUserId: null,
  slug: null,
  brandName: 'AcctHub Test',
  brandTagline: null,
  supportLabel: null,
  supportUrl: null,
  supportNote: null,
  announcementBanner: null,
  markupPercent: 0,
  commissionRate: 0,
  resolvedVia: 'main',
  isSuspended: false,
};

const ADMIN_ACTOR = {
  actorUserId: 1,
  actorEmail: 'admin@accthub.local',
  actorRole: 'admin' as const,
  ip: '127.0.0.1',
  userAgent: 'vitest-wave45',
};

describe('Wave 45：即时风控预选卡软锁与跨场次秒杀拦截、套餐原子快照恢复防半套/双扣、拼团与直收补款库存回补对称性（子域 #2）', () => {
  let ctx: TestAppContext;
  let catId: number;
  let buyerAId: number;
  let buyerBId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = await createTestApp();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w45-grp', name: 'Wave45 Group', sortOrder: 1 })
      .returning({ id: categoryGroups.id });
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w45-cat', name: 'Wave45 Cat', sortOrder: 1 })
      .returning({ id: categories.id });
    catId = cat.id;

    const [uA] = await ctx.db
      .insert(users)
      .values({
        email: 'w45-buyer-a@example.com',
        displayName: 'Wave45 Buyer A',
        passwordHash: 'hash',
        role: 'user',
        balance: 2000,
        promoBalance: 50,
      })
      .returning({ id: users.id });
    buyerAId = uA.id;

    const [uB] = await ctx.db
      .insert(users)
      .values({
        email: 'w45-buyer-b@example.com',
        displayName: 'Wave45 Buyer B',
        passwordHash: 'hash',
        role: 'user',
        balance: 2000,
        promoBalance: 0,
      })
      .returning({ id: users.id });
    buyerBId = uB.id;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ctx.close();
  });

  async function makeUserRequest(userId: number, _email: string, body: unknown, ip = '203.0.113.45') {
    const token = await issueAuthSession(ctx.db, ctx.env, {
      id: userId,
      role: 'user',
      siteAgentId: 0,
      sessionVersion: 0,
    });
    return new Request('https://shop.example.com/api/orders', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
        'cf-connecting-ip': ip,
      },
      body: JSON.stringify(body),
    });
  }

  it('1. 即时余额预选卡密订单命中 risk_review 期间全链路软锁靓号，审核放行精准交付所选靓号且退款后自动解锁回池', async () => {
    await ctx.db
      .insert(siteSettings)
      .values({ key: 'risk_review_order_amount_threshold', value: '100' })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: '100' },
      });

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-selectable-vip',
        title: 'Wave45 预选靓号商品',
        basePrice: 120,
        stockMode: 'cards',
        deliveryType: 'auto',
        allowCardSelection: 1,
        cardSelectFee: 15,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 120 }]),
        isActive: 1,
      })
      .returning();

    const prepared = await prepareInventoryCredentials(ctx.env, prod.id, [
      'PLAIN-BLIND-001',
      'VIP-GOLD-888',
      'VIP-SILVER-999',
    ]);
    const insertedCards = await ctx.db
      .insert(productCards)
      .values([
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: prepared.rows[0].content,
          credentialFingerprint: prepared.rows[0].fingerprint,
          publicLabel: '',
          selectFee: 0,
          status: 'available',
        },
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: prepared.rows[1].content,
          credentialFingerprint: prepared.rows[1].fingerprint,
          publicLabel: '靓号-888',
          selectFee: 20,
          status: 'available',
        },
        {
          ownerAgentId: 0,
          productId: prod.id,
          specId: 'std',
          cardContent: prepared.rows[2].content,
          credentialFingerprint: prepared.rows[2].fingerprint,
          publicLabel: '靓号-999',
          selectFee: 15,
          status: 'available',
        },
      ])
      .returning();
    const vip888 = insertedCards[1];
    const vip999 = insertedCards[2];

    // 买家 A 使用余额购买 VIP-888（总额 140 > 100 触发风控 risk_review）
    const reqA = await makeUserRequest(buyerAId, 'w45-buyer-a@example.com', {
      product_id: prod.id,
      spec_id: 'std',
      quantity: 1,
      contact_email: 'w45-buyer-a@example.com',
      payment_method: 'balance',
      selected_card_id: vip888.id,
    });
    const resA = await createRetailOrder(ctx.env, reqA, MAIN_TENANT, {
      product_id: prod.id,
      spec_id: 'std',
      quantity: 1,
      contact_email: 'w45-buyer-a@example.com',
      payment_method: 'balance',
      selected_card_id: vip888.id,
    });
    expect(resA.order.status).toBe('risk_review');
    expect(resA.order.total_amount).toBe(140);
    const orderNoA = resA.order.order_no;

    // 1) 前台公开可选列表已自动隐藏被即时风控单软锁的 VIP-888，仅剩 VIP-999
    const publicListWhileHeld = await listSelectableCardsPublic(ctx.env, MAIN_TENANT, prod.slug, 'std');
    expect(publicListWhileHeld.cards.map((c) => c.id)).toEqual([vip999.id]);

    // 2) 买家 B 并发指定 VIP-888 下单必须被 409 软锁拒绝
    const reqBSteal = await makeUserRequest(
      buyerBId,
      'w45-buyer-b@example.com',
      {
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w45-buyer-b@example.com',
        payment_method: 'balance',
        selected_card_id: vip888.id,
      },
      '203.0.113.46'
    );
    await expect(
      createRetailOrder(ctx.env, reqBSteal, MAIN_TENANT, {
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w45-buyer-b@example.com',
        payment_method: 'balance',
        selected_card_id: vip888.id,
      })
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' } satisfies Partial<AppError>);

    // 3) 关闭金额风控让买家 B 买走普通盲盒卡，再由买家 B 买 VIP-999 进入 risk_review（此时库存仅剩被软锁的 VIP-888 与 VIP-999）
    await ctx.db
      .update(siteSettings)
      .set({ value: '130' })
      .where(eq(siteSettings.key, 'risk_review_order_amount_threshold'));
    const reqBBlind = await makeUserRequest(
      buyerBId,
      'w45-buyer-b@example.com',
      {
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w45-buyer-b@example.com',
        payment_method: 'balance',
      },
      '203.0.113.46'
    );
    const resBBlind = await createRetailOrder(ctx.env, reqBBlind, MAIN_TENANT, {
      product_id: prod.id,
      spec_id: 'std',
      quantity: 1,
      contact_email: 'w45-buyer-b@example.com',
      payment_method: 'balance',
    });
    expect(resBBlind.order.status).toBe('delivered');
    expect(resBBlind.order.delivered_payload).toBe('PLAIN-BLIND-001');

    const reqB999 = await makeUserRequest(
      buyerBId,
      'w45-buyer-b@example.com',
      {
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'w45-buyer-b@example.com',
        payment_method: 'balance',
        selected_card_id: vip999.id,
      },
      '203.0.113.46'
    );
    const resB999 = await createRetailOrder(ctx.env, reqB999, MAIN_TENANT, {
      product_id: prod.id,
      spec_id: 'std',
      quantity: 1,
      contact_email: 'w45-buyer-b@example.com',
      payment_method: 'balance',
      selected_card_id: vip999.id,
    });
    expect(resB999.order.status).toBe('risk_review');

    // 此时全场可用非软锁卡密为 0；总控放行买家 A 订单不被自身软锁死锁，精准交付 [靓号-888] VIP-GOLD-888
    const approvedA = await approveRiskOrder(ctx.env, ADMIN_ACTOR, orderNoA, 'https://shop.example.com');
    expect(approvedA).toMatchObject({
      ok: true,
      status: 'delivered',
      delivered_payload: '[靓号-888] VIP-GOLD-888',
    });
    const markerAAfter = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderRiskSelectedCardKey(orderNoA)))
      .get();
    expect(markerAAfter).toBeUndefined();

    // 4) 对买家 B 的 VIP-999 待审单执行退款：软锁自动解除，VIP-999 保持 available 重新回到公开可选池
    const orderRowB999 = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, resB999.order.order_no))
      .get();
    if (!orderRowB999) throw new Error('expected orderRowB999');
    const [refundB999] = await ctx.db
      .insert(orderRefunds)
      .values({
        orderNo: orderRowB999.orderNo,
        operationId: 'op-w45-vip999',
        siteAgentId: 0,
        mode: 'automatic',
        route: 'wallet',
        status: 'pending',
        provider: 'balance',
        originalPayment: orderRowB999.orderNo,
        currency: 'CNY',
        amount: 135,
        amountCny: 135,
      })
      .returning();
    await finishOrderRefund(ctx.env.DB, orderRowB999, refundB999);

    const card999After = await ctx.db.select().from(productCards).where(eq(productCards.id, vip999.id)).get();
    expect(card999After?.status).toBe('available');
    const publicListAfterRefund = await listSelectableCardsPublic(ctx.env, MAIN_TENANT, prod.slug, 'std');
    expect(publicListAfterRefund.cards.map((c) => c.id)).toEqual([vip999.id]);
  });

  it('2. 即时余额秒杀单进入 risk_review 持久化场次起始时间，跨场次切换后管理端放行严格拦截不侵占新秒杀名额', async () => {
    await ctx.db
      .insert(siteSettings)
      .values({ key: 'risk_review_order_amount_threshold', value: '40' })
      .onConflictDoUpdate({
        target: siteSettings.key,
        set: { value: '40' },
      });

    const campaign1Start = '2026-05-01T00:00:00Z';
    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-instant-flash-rotate',
        title: 'Wave45 即时秒杀跨期防穿透商品',
        basePrice: 120,
        stockMode: 'manual_stock',
        deliveryType: 'auto',
        manualStock: 5,
        flashSalePrice: 49,
        flashSaleStartAt: campaign1Start,
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 2,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 120 }]),
        isActive: 1,
      })
      .returning();

    const req = await makeUserRequest(buyerAId, 'w45-buyer-a@example.com', {
      product_id: flashProd.id,
      spec_id: 'std',
      quantity: 1,
      contact_email: 'w45-buyer-a@example.com',
      payment_method: 'balance',
    });
    const heldRes = await createRetailOrder(ctx.env, req, MAIN_TENANT, {
      product_id: flashProd.id,
      spec_id: 'std',
      quantity: 1,
      contact_email: 'w45-buyer-a@example.com',
      payment_method: 'balance',
    });
    expect(heldRes.order.status).toBe('risk_review');
    expect(heldRes.order.total_amount).toBe(49);

    const flashMarker = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderRiskFlashSaleKey(heldRes.order.order_no)))
      .get();
    expect(flashMarker?.attemptId).toBe(`fs:${campaign1Start}|2099-01-01T00:00:00Z`);

    // 商户结束第 1 轮秒杀并上线第 2 轮新秒杀（价格 89，限量 1 件）
    await ctx.db
      .update(products)
      .set({
        flashSalePrice: 89,
        flashSaleStartAt: '2026-12-13T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
      })
      .where(eq(products.id, flashProd.id));

    await expect(
      approveRiskOrder(ctx.env, ADMIN_ACTOR, heldRes.order.order_no, 'https://shop.example.com')
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' } satisfies Partial<AppError>);

    const afterProd = await ctx.db.select().from(products).where(eq(products.id, flashProd.id)).get();
    const afterOrder = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, heldRes.order.order_no))
      .get();
    expect(afterProd).toMatchObject({ flashSaleSold: 0, manualStock: 5 });
    expect(afterOrder?.status).toBe('risk_review');
  });

  it('3. 组合套餐半套中断防误判残缺交付并全量回补子品库存，完整快照崩溃重入幂等恢复零双扣', async () => {
    const [childCardProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-child-card',
        title: '子品卡密A',
        basePrice: 30,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准', price: 30 }]),
        isActive: 1,
      })
      .returning();
    const [childSeatProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-child-seat',
        title: '子品车队B',
        basePrice: 30,
        stockMode: 'seats',
        seatTotal: 5,
        seatUsed: 1,
        salesCount: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '席位', price: 30 }]),
        isActive: 1,
      })
      .returning();
    const [childManualProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-child-manual',
        title: '子品手动C',
        basePrice: 30,
        stockMode: 'manual_stock',
        manualStock: 5,
        salesCount: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '手动', price: 30 }]),
        isActive: 1,
      })
      .returning();

    const bundleRules = [
      { product_id: childCardProd.id, spec_id: 'std', quantity: 2, title: childCardProd.title },
      { product_id: childSeatProd.id, spec_id: 'std', quantity: 1, title: childSeatProd.title },
      { product_id: childManualProd.id, spec_id: 'std', quantity: 2, title: childManualProd.title },
    ];
    const [bundleProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-mixed-bundle',
        title: 'Wave45 混合三合一组合包',
        basePrice: 88,
        stockMode: 'cards',
        bundleItemsJson: JSON.stringify(bundleRules),
        specsJson: JSON.stringify([{ id: 'std', name: '全套版', price: 88 }]),
        isActive: 1,
      })
      .returning();

    const prepared = await prepareInventoryCredentials(ctx.env, childCardProd.id, [
      'BUNDLE-CARD-1',
      'BUNDLE-CARD-2',
      'BUNDLE-CARD-3',
    ]);
    const cards = await ctx.db
      .insert(productCards)
      .values(
        prepared.rows.map((r) => ({
          ownerAgentId: 0,
          productId: childCardProd.id,
          specId: 'std',
          cardContent: r.content,
          credentialFingerprint: r.fingerprint,
          status: 'available',
        }))
      )
      .returning();

    // 3A: 模拟余额套餐单（order.quantity = 1）在仅认领 1 张卡密 + 1 个席位 + 2 件手动库存（done: false）时崩溃超时
    const partialOrderNo = 'W45-ORD-BUNDLE-PARTIAL';
    await ctx.db.insert(orders).values({
      orderNo: partialOrderNo,
      userId: buyerAId,
      productId: bundleProd.id,
      productTitle: bundleProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 88,
      totalAmount: 88,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: 'w45-buyer-a@example.com',
      fulfillmentSource: 'local',
    });
    await ctx.db.insert(walletEvents).values({
      eventKey: orderDebitKey(partialOrderNo),
      attemptId: 'tok-w45-partial-debit',
      amount: -88,
      createdAt: '2020-01-01 00:00:00',
    });
    await ctx.db.update(users).set({ balance: 1912 }).where(eq(users.id, buyerAId));

    let snap = {
      v: 1 as const,
      step: 0,
      done: false,
      seats: [] as [number, number][],
      manuals: [] as [number, number][],
      sales: [] as [number, number][],
    };
    await initBundleOrderClaimsRepo(ctx.db, partialOrderNo, snap);
    await claimSingleCardAtomic(ctx.db, cards[0].id, partialOrderNo); // 仅认领了 1 张（与 order.quantity=1 相等！）
    snap = { ...snap, step: 1, seats: [[childSeatProd.id, 1]] };
    expect(
      await claimBundleChildSeatWithSnapshotRepo(ctx.db, {
        orderNo: partialOrderNo,
        productId: childSeatProd.id,
        quantity: 1,
        nextSnapshot: snap,
      })
    ).toBe(2);
    snap = { ...snap, step: 2, manuals: [[childManualProd.id, 2]] };
    expect(
      await claimBundleChildManualWithSnapshotRepo(ctx.db, {
        orderNo: partialOrderNo,
        productId: childManualProd.id,
        quantity: 2,
        nextSnapshot: snap,
      })
    ).toBe(true);

    // 验证恢复器不会把 1 张子卡误判为整单交付，而是全量回补 3 个子品库存并退回买家余额
    const recoveredCount = await recoverExpiredBalanceOrders(ctx.env);
    expect(recoveredCount).toBe(1);

    const abortedOrder = await ctx.db.select().from(orders).where(eq(orders.orderNo, partialOrderNo)).get();
    expect(abortedOrder?.status).toBe('refunded');
    expect((await ctx.db.select().from(users).where(eq(users.id, buyerAId)).get())?.balance).toBe(2000);
    expect(
      (await ctx.db.select().from(productCards).where(eq(productCards.id, cards[0].id)).get())?.status
    ).toBe('available');
    expect(await ctx.db.select().from(products).where(eq(products.id, childSeatProd.id)).get()).toMatchObject(
      {
        seatUsed: 1,
        salesCount: 1,
      }
    );
    expect(
      await ctx.db.select().from(products).where(eq(products.id, childManualProd.id)).get()
    ).toMatchObject({
      manualStock: 5,
      salesCount: 0,
    });
    expect(await readBundleOrderClaimsRepo(ctx.db, partialOrderNo)).toBeNull();

    // 3B: 异步套餐单已完成全套扣库（2 张卡 + 1 席位 + 2 手动库存，done: true），在终态落库前崩溃 -> 重入直接解密恢复零双扣
    const resumeOrderNo = 'W45-ORD-BUNDLE-RESUME';
    const resumeIntentNo = 'PI-W45-BUNDLE-RESUME';
    const lease = { intentNo: resumeIntentNo, token: 'lease-w45-bundle' };
    await ctx.db.insert(paymentIntents).values({
      intentNo: resumeIntentNo,
      bizType: 'order',
      bizRef: resumeOrderNo,
      userId: buyerAId,
      provider: 'stripe',
      providerTradeNo: 'ch_w45_bundle_resume',
      amountCny: 88,
      payAmount: 88,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: lease.token,
      fulfillLeaseUntil: new Date(Date.now() + 120_000).toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      payloadJson: JSON.stringify({
        fulfillment: { specId: 'std', stockMode: 'cards', deliveryType: 'auto' },
      }),
    });
    await ctx.db.insert(orders).values({
      orderNo: resumeOrderNo,
      userId: buyerAId,
      productId: bundleProd.id,
      productTitle: bundleProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 88,
      totalAmount: 88,
      status: 'processing',
      paymentMethod: 'stripe',
      paymentIntentNo: resumeIntentNo,
      contactEmail: 'w45-buyer-a@example.com',
      fulfillmentSource: 'local',
    });

    const firstPass = await fulfillBundleCardsAtomically(ctx.env, ctx.db, {
      orderNo: resumeOrderNo,
      bundleProductId: bundleProd.id,
      bundleOwnerAgentId: 0,
      bundleItems: bundleRules,
      quantity: 1,
      contactEmail: 'w45-buyer-a@example.com',
    });
    expect(firstPass.ok).toBe(true);
    expect((await readBundleOrderClaimsRepo(ctx.db, resumeOrderNo))?.done).toBe(true);

    // 异步恢复重入：尽管剩余卡密只剩 1 张（不足新扣 2 张），仍通过 done 快照直接恢复成功且不碰第 3 张卡
    await fulfillPaidAsyncOrder(
      ctx.env,
      resumeOrderNo,
      { fulfillment: { specId: 'std', stockMode: 'cards', deliveryType: 'auto' } },
      'https://shop.example.com',
      {
        allowProcessingRecovery: true,
        lease,
        renewLease: async () => undefined,
      }
    );

    const resumedOrder = await ctx.db.select().from(orders).where(eq(orders.orderNo, resumeOrderNo)).get();
    expect(resumedOrder?.status).toBe('delivered');
    const deliveredText = await readDeliveryPayload(
      ctx.env,
      resumeOrderNo,
      resumedOrder?.deliveredPayload || ''
    );
    expect(deliveredText).toContain('【子品卡密A】BUNDLE-CARD-1');
    expect(deliveredText).toContain('【子品卡密A】BUNDLE-CARD-2');
    expect(deliveredText).toContain('【子品车队B】车队编号');
    expect(deliveredText).toContain('【子品手动C】专属工单号');
    expect(
      (await ctx.db.select().from(productCards).where(eq(productCards.id, cards[2].id)).get())?.status
    ).toBe('available');
    expect(
      (await ctx.db.select().from(products).where(eq(products.id, childSeatProd.id)).get())?.seatUsed
    ).toBe(2);
    expect(
      (await ctx.db.select().from(products).where(eq(products.id, childManualProd.id)).get())?.manualStock
    ).toBe(3);
    expect(await readBundleOrderClaimsRepo(ctx.db, resumeOrderNo)).toBeNull();
  });

  it('4. 拼团满员车队席位崩溃重入零双扣、出站 order.delivered Webhook 广播，且已超时场次重入直接收敛退款', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
    const webhookSecretEnc = await sealScopedVaultCredential(
      ctx.env,
      outboundWebhookSecretScope(0),
      'whsec_wave45_gb'
    );
    await ctx.db.insert(outboundWebhooks).values({
      ownerAgentId: 0,
      name: 'Wave45 GB Delivered Hook',
      url: 'https://hooks.example.org/accthub-gb',
      secretEnc: webhookSecretEnc,
      eventsJson: JSON.stringify(['order.delivered']),
      enabled: 1,
      allowFulfillOverride: 0,
    });

    const [seatGbProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-gb-seats',
        title: 'Wave45 拼团车队席位品',
        basePrice: 60,
        stockMode: 'seats',
        deliveryType: 'auto',
        seatTotal: 5,
        seatUsed: 1,
        salesCount: 1,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 35,
        groupBuyHours: 24,
        specsJson: JSON.stringify([{ id: 'std', name: '合租席位', price: 60 }]),
        isActive: 1,
      })
      .returning();

    const [session] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW45SEAT',
        siteAgentId: 0,
        productId: seatGbProd.id,
        specId: 'std',
        leaderUserId: buyerAId,
        leaderName: 'Buyer A',
        requiredSize: 2,
        currentSize: 2,
        groupPrice: 35,
        status: 'completed',
        completedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      })
      .returning();

    const stuckMemberOrderNo = 'W45-ORD-GB-SEAT-STUCK';
    await ctx.db.insert(orders).values({
      orderNo: stuckMemberOrderNo,
      publicOrderNo: 'PUB-W45-GB-SEAT',
      userId: buyerBId,
      productId: seatGbProd.id,
      productTitle: seatGbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 35,
      totalAmount: 35,
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: 'w45-buyer-b@example.com',
      fulfillmentSource: 'local',
      groupBuySessionId: session.id,
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: session.id,
      userId: buyerBId,
      orderNo: stuckMemberOrderNo,
      email: 'w45-buyer-b@example.com',
      paidAmount: 35,
      promoUsedAmount: 0,
      status: 'paid',
    });

    // 模拟崩溃前已通过 postBalanceOrderStock 占用席位 #2（seatUsed: 1 -> 2）
    const claimedEndSeat = await postBalanceOrderStock(ctx.db, stuckMemberOrderNo, {
      productId: seatGbProd.id,
      quantity: 1,
      mode: 'seats',
    });
    expect(claimedEndSeat).toBe(2);

    // 定时巡检恢复：必须直接复用席位 #2 断点完成交付（seatUsed 维持 2 不会双扣变 3），并触发出站 order.delivered Webhook
    await runScheduledGroupBuyMaintenance(ctx.env);

    const recoveredOrder = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, stuckMemberOrderNo))
      .get();
    const afterSeatProd = await ctx.db.select().from(products).where(eq(products.id, seatGbProd.id)).get();
    expect(recoveredOrder?.status).toBe('delivered');
    expect(afterSeatProd).toMatchObject({ seatUsed: 2, salesCount: 2 });
    expect(await readBalanceOrderStock(ctx.db, stuckMemberOrderNo)).toBeNull();
    const deliveredSeatText = await readDeliveryPayload(
      ctx.env,
      stuckMemberOrderNo,
      recoveredOrder?.deliveredPayload || ''
    );
    expect(deliveredSeatText).toContain('专属席位 #2');
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://hooks.example.org/accthub-gb',
      expect.objectContaining({ method: 'POST' })
    );

    // 4B: 关联场次已 expired_refunded 时，滞留 processing 的重入订单直接收敛为 refunded 并回滚优惠券，不会复活为 grouping
    const [cpn] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W45GBCPN',
        name: 'Wave45 GB Coupon',
        discountType: 'fixed',
        discountValue: 5,
        minOrderAmount: 10,
        maxUses: 5,
        usedCount: 1,
        isActive: 1,
      })
      .returning();
    const [expiredSession] = await ctx.db
      .insert(groupBuySessions)
      .values({
        code: 'GBW45EXPIRED',
        siteAgentId: 0,
        productId: seatGbProd.id,
        specId: 'std',
        leaderUserId: buyerAId,
        leaderName: 'Buyer A',
        requiredSize: 3,
        currentSize: 1,
        groupPrice: 35,
        status: 'expired_refunded',
        expiresAt: '2020-01-01T00:00:00Z',
      })
      .returning();
    const lateRetryOrderNo = 'W45-ORD-GB-EXPIRED-RETRY';
    await ctx.db.insert(orders).values({
      orderNo: lateRetryOrderNo,
      userId: buyerAId,
      productId: seatGbProd.id,
      productTitle: seatGbProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 35,
      totalAmount: 30,
      couponCode: 'W45GBCPN',
      status: 'processing',
      paymentMethod: 'balance',
      contactEmail: 'w45-buyer-a@example.com',
      groupBuySessionId: expiredSession.id,
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: expiredSession.id,
      userId: buyerAId,
      orderNo: lateRetryOrderNo,
      email: 'w45-buyer-a@example.com',
      paidAmount: 30,
      promoUsedAmount: 0,
      status: 'paid',
    });
    const beforeBal = (await ctx.db.select().from(users).where(eq(users.id, buyerAId)).get())?.balance ?? 0;

    const retryGbRes = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: seatGbProd,
      specId: 'std',
      orderNo: lateRetryOrderNo,
      user: { id: buyerAId, displayName: 'Wave45 Buyer A', email: 'w45-buyer-a@example.com' },
      contactEmail: 'w45-buyer-a@example.com',
      paidAmount: 30,
      promoUsedAmount: 0,
      mode: 'join',
      groupBuyCode: expiredSession.code,
      originUrl: 'https://shop.example.com',
      couponRollback: { kind: 'direct', couponId: cpn.id },
    });
    expect(retryGbRes.refundedOnJoinConflict).toBe(true);
    expect(retryGbRes.finalOrderStatus).toBe('refunded');
    expect(
      (await ctx.db.select().from(orders).where(eq(orders.orderNo, lateRetryOrderNo)).get())?.status
    ).toBe('refunded');
    expect((await ctx.db.select().from(users).where(eq(users.id, buyerAId)).get())?.balance).toBe(
      beforeBal + 30
    );
    expect((await ctx.db.select().from(coupons).where(eq(coupons.id, cpn.id)).get())?.usedCount).toBe(0);
  });

  it('5. 管理端风控放行终态撞在途退款时自动释放未交付卡密防误隔离报废，且直收补款严格遵守 upstreamOnly 快照', async () => {
    // 5A: 模拟 approveRiskOrder 在完成认领卡密后、completeAdminOrderFulfillRepo 落盘前出现并发在途退款
    // 利用缺少有效交付文本触发的终态前拦截，或构造带有 activeRefund 的并发竞争检验：
    // 更真实地：通过 spy 拦截或子品套餐 / 交付前注入 activeRefund 验证未交付卡密在回退 risk_review 时 100% 释放回 available
    const [cardProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w45-risk-refund-race',
        title: 'Wave45 风控放行并发退款保护品',
        basePrice: 100,
        stockMode: 'cards',
        deliveryType: 'auto',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    const prep = await prepareInventoryCredentials(ctx.env, cardProd.id, ['SAFE-CARD-NO-QUARANTINE']);
    const [onlyCard] = await ctx.db
      .insert(productCards)
      .values({
        ownerAgentId: 0,
        productId: cardProd.id,
        specId: 'std',
        cardContent: prep.rows[0].content,
        credentialFingerprint: prep.rows[0].fingerprint,
        status: 'available',
      })
      .returning();

    const raceOrderNo = 'W45-ORD-ADMIN-REFUND-RACE';
    const [raceOrder] = await ctx.db
      .insert(orders)
      .values({
        orderNo: raceOrderNo,
        userId: buyerAId,
        productId: cardProd.id,
        productTitle: cardProd.title,
        specId: 'std',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        status: 'risk_review',
        paymentMethod: 'balance',
        contactEmail: 'w45-buyer-a@example.com',
        fulfillmentSource: 'local',
      })
      .returning();

    // 在 sealDeliveryPayload 阶段模拟并发线程插入了一条 pending 退款单，触发 completeAdminOrderFulfillRepo CAS 拒写
    const credMod = await import('../../worker/infra/credential-storage');
    const origSeal = credMod.sealDeliveryPayload;
    const sealSpy = vi.spyOn(credMod, 'sealDeliveryPayload').mockImplementationOnce(async (...args) => {
      await ctx.db.insert(orderRefunds).values({
        orderNo: raceOrderNo,
        operationId: 'op-w45-race-refund',
        siteAgentId: 0,
        mode: 'automatic',
        route: 'wallet',
        status: 'pending',
        provider: 'balance',
        originalPayment: raceOrderNo,
        currency: 'CNY',
        amount: 100,
        amountCny: 100,
      });
      return origSeal(...args);
    });

    await expect(
      approveRiskOrder(ctx.env, ADMIN_ACTOR, raceOrderNo, 'https://shop.example.com')
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' } satisfies Partial<AppError>);
    sealSpy.mockRestore();

    // 卡密已在回退 risk_review 前释放回 available（orderNo = null），销量归零
    const cardAfterRace = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.id, onlyCard.id))
      .get();
    expect(cardAfterRace).toMatchObject({ status: 'available', orderNo: null });
    expect((await ctx.db.select().from(products).where(eq(products.id, cardProd.id)).get())?.salesCount).toBe(
      0
    );
    expect((await ctx.db.select().from(orders).where(eq(orders.orderNo, raceOrderNo)).get())?.status).toBe(
      'risk_review'
    );

    // 紧接着并发退款完成结算：因为未交付卡密已被干净释放，不会被 finishOrderRefund 误置为 quarantined！
    const pendingRefund = await ctx.db
      .select()
      .from(orderRefunds)
      .where(eq(orderRefunds.orderNo, raceOrderNo))
      .get();
    if (!pendingRefund) throw new Error('expected pendingRefund');
    await finishOrderRefund(ctx.env.DB, raceOrder, pendingRefund);
    expect((await ctx.db.select().from(orders).where(eq(orders.orderNo, raceOrderNo)).get())?.status).toBe(
      'refunded'
    );
    expect(
      (await ctx.db.select().from(productCards).where(eq(productCards.id, onlyCard.id)).get())?.status
    ).toBe('available');

    // 5B: 分站直收 awaiting_agent_funding 订单携带 upstreamOnly: true 但无健康上游时，retryAgentOrderFunding 严禁误发本地卡密且全额退还拿货底价
    const [agentUser] = await ctx.db
      .insert(users)
      .values({
        email: 'w45-agent@example.com',
        displayName: 'Wave45 Agent',
        passwordHash: 'hash',
        role: 'agent',
        balance: 500,
        promoBalance: 0,
      })
      .returning();
    const [agentRow] = await ctx.db
      .insert(agents)
      .values({
        userId: agentUser.id,
        slug: 'w45shop',
        brandName: 'Wave45 Shop',
        apiKey: '',
        markupPercent: 10,
        status: 'active',
      })
      .returning();

    const dcOrderNo = 'W45-ORD-DC-UPSTREAM-ONLY';
    const dcIntentNo = 'PI-W45-DC-UPSTREAM-ONLY';
    await ctx.db.insert(paymentIntents).values({
      intentNo: dcIntentNo,
      bizType: 'order',
      bizRef: dcOrderNo,
      siteAgentId: agentRow.id,
      paymentOwnerAgentId: agentRow.id,
      settlementMode: 'tenant_direct_collect',
      userId: buyerBId,
      provider: 'stripe',
      providerTradeNo: 'ch_w45_dc_up_only',
      amountCny: 110,
      payAmount: 110,
      currency: 'CNY',
      status: 'paid',
      fulfillStatus: 'done',
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      payloadJson: JSON.stringify({
        fulfillment: {
          specId: 'std',
          stockMode: 'cards',
          deliveryType: 'auto',
          upstreamOnly: true,
          mainUnitPrice: 100,
        },
      }),
    });
    await ctx.db.insert(orders).values({
      orderNo: dcOrderNo,
      userId: buyerBId,
      agentId: agentRow.id,
      productId: cardProd.id,
      productOwnerAgentId: 0,
      settlementMode: 'tenant_direct_collect',
      productTitle: cardProd.title,
      specId: 'std',
      quantity: 1,
      unitPrice: 110,
      totalAmount: 110,
      status: 'awaiting_agent_funding',
      paymentMethod: 'stripe',
      paymentIntentNo: dcIntentNo,
      contactEmail: 'w45-buyer-b@example.com',
      fulfillmentSource: 'local',
    });

    await expect(
      retryAgentOrderFunding(
        ctx.env,
        {
          user: mapAuthUserRow(agentUser),
          agent: mapAgentRow(agentRow),
          agentRow,
          tier: null,
          tenant: {
            ...MAIN_TENANT,
            isSubAgent: true,
            agentId: agentRow.id,
            ownerUserId: agentUser.id,
            slug: agentRow.slug,
            capabilities: {
              allow_own_payment: true,
              allow_private_products: true,
              allow_custom_domain: true,
              max_custom_domains: 1,
              show_api_docs: true,
              inherit_platform_help: true,
            },
          },
        },
        dcOrderNo,
        'https://w45shop.example.com'
      )
    ).rejects.toMatchObject({ status: 409, code: 'CONFLICT' } satisfies Partial<AppError>);

    // 本地卡密未被误发，站长余额已自动原路退还至 500，订单推进为 fulfillment_failed
    expect(
      (await ctx.db.select().from(productCards).where(eq(productCards.id, onlyCard.id)).get())?.status
    ).toBe('available');
    expect((await ctx.db.select().from(users).where(eq(users.id, agentUser.id)).get())?.balance).toBe(500);
    expect((await ctx.db.select().from(orders).where(eq(orders.orderNo, dcOrderNo)).get())?.status).toBe(
      'fulfillment_failed'
    );
  });
});
