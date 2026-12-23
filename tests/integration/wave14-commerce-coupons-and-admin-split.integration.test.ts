import fs from 'node:fs';
import path from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { eq } from 'drizzle-orm';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductEditorDrawer } from '../../src/features/admin-catalog/product-editor/ProductEditorDrawer';
import { AdminUpstreamPanel } from '../../src/features/admin-upstream/AdminUpstreamPanel';
import { I18nProvider } from '../../src/i18n';
import { queryKeys } from '../../src/queries/query-keys';
import {
  agentTiers,
  categories,
  categoryGroups,
  coupons,
  groupBuyMembers,
  groupBuySessions,
  orders,
  paymentIntents,
  productCards,
  products,
  productUpstreamBindings,
  promoTransactions,
  tenantPaymentPlugins,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { readWalletEvent } from '../../worker/domains/account/wallet-event.repo';
import { lockExpiredGroupBuyCasRepo } from '../../worker/domains/commerce/group-buy.repo';
import { runScheduledGroupBuyMaintenance } from '../../worker/domains/commerce/group-buy.service';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import {
  balanceOrderFlashSaleKey,
  claimDirectOrderCoupon,
  rollbackDirectOrderCoupon,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { recoverExpiredBalanceOrders } from '../../worker/domains/orders/orders.balance-recovery.service';
import { balanceOrderCouponKey, orderDebitKey } from '../../worker/domains/orders/orders.wallet.repo';
import { markPaymentIntentExpired } from '../../worker/domains/payment/payment.order.repo';
import {
  executeFulfillForPaidIntent,
  finalizeFulfilledPayment,
} from '../../worker/domains/payment/payment.recovery';
import { mapPaymentIntentRow } from '../../worker/domains/payment/payment.repo';
import { updateUpstreamOrderRepo } from '../../worker/domains/upstream/upstream.orders.repo';

import { hashPassword } from '../../worker/infra/auth-crypto';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 14：拼团超时关单退款、秒杀库存透支边界、优惠券跨租户/并发核销回滚与后台两大重型面板按需拆包集成验证', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };
  let catId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w14-grp', name: 'Wave14 测试大类', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w14-cat', name: 'Wave14 测试分类', sortOrder: 1 })
      .returning();
    catId = cat.id;
  });

  afterEach(() => {
    vi.useRealTimers();
    ctx.close();
  });

  async function assertAllFinanceChecksPass() {
    const recon = await getFinanceReconciliation(ctx.env, '30');
    for (const check of recon.integrity_checks) {
      expect(check.passed, `${check.key}: ${check.detail}`).toBe(true);
      expect(check.count, `${check.key} count`).toBe(0);
    }
  }

  async function createFundedMember(email: string, cashBalance: number, promoBalance = 0, siteAgentId = 0) {
    const pwdHash = await hashPassword('Wave14Pass!');
    const [u] = await ctx.db
      .insert(users)
      .values({
        siteAgentId,
        email,
        displayName: email.split('@')[0],
        passwordHash: pwdHash,
        balance: 0,
        promoBalance: 0,
      })
      .returning();
    if (cashBalance > 0) {
      await ctx.jsonRequest(`/api/admin/members/${u.id}/adjust-balance`, {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ amount: cashBalance, reason: 'Wave14 测试注资' }),
      });
    }
    if (promoBalance > 0) {
      await ctx.db.update(users).set({ promoBalance }).where(eq(users.id, u.id));
      await ctx.db.insert(promoTransactions).values({
        userId: u.id,
        type: 'reward',
        amount: promoBalance,
        balanceAfter: promoBalance,
        refNo: `W14-PROMO-${u.id}`,
        note: 'Wave14 测试推广金',
      });
    }
    resetRateLimitBucketsForTest();
    const origin = siteAgentId > 0 ? `http://agent${siteAgentId}.localhost` : 'http://localhost';
    const loginRes = await ctx.jsonRequest<{ token: string }>(`${origin}/api/auth/login`, {
      method: 'POST',
      body: JSON.stringify({ email, password: 'Wave14Pass!' }),
    });
    expect(loginRes.status).toBe(200);
    return { user: u, headers: { Authorization: `Bearer ${loginRes.data.token}` } };
  }

  it('1. 拼团压线满团防 Cron 误关单、入团与锁单单批原子自愈、超时退余额/推广金/券 + 删号毒丸防死锁 + 直收与风控放行防套利', async () => {
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w14-gb-prod',
        title: 'Wave14 拼团商品',
        basePrice: 100,
        stockMode: 'cards',
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 50,
        groupBuyHours: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '合租位', price: 100 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      { productId: gbProd.id, specId: 'std', cardContent: 'W14-GB-CARD-1', status: 'available' },
      { productId: gbProd.id, specId: 'std', cardContent: 'W14-GB-CARD-2', status: 'available' },
      { productId: gbProd.id, specId: 'std', cardContent: 'W14-GB-CARD-3', status: 'available' },
    ]);

    const m1 = await createFundedMember('w14-gb1@example.test', 200, 20);
    const m2 = await createFundedMember('w14-gb2@example.test', 200, 0);

    // A) 模拟压线满团崩溃：2/2 已满员但场次仍处于 open 且已过 expires_at -> lockExpiredGroupBuyCasRepo 必须拒绝误关单，Cron 自动推进 completed 并发卡！
    const startRes = await ctx.jsonRequest<{
      order: { order_no: string; status: string; group_buy_session: { id: number; code: string } };
    }>('/api/orders', {
      method: 'POST',
      headers: m1.headers,
      body: JSON.stringify({
        product_id: gbProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: m1.user.email,
        payment_method: 'balance',
        group_buy_mode: 'start',
      }),
    });
    expect(startRes.status).toBe(200);
    expect(startRes.data.order.status).toBe('grouping');
    const s1Id = startRes.data.order.group_buy_session.id;
    const s1Ord1 = startRes.data.order.order_no;

    // 模拟崩溃悬空单：将已入团订单回拨至 processing 且借记事件过期 >10 分钟 -> recoverExpiredBalanceOrders 必须自愈回 grouping 而不会误撤单产生幽灵成员！
    await ctx.db.update(orders).set({ status: 'processing' }).where(eq(orders.orderNo, s1Ord1));
    await ctx.db
      .update(walletEvents)
      .set({ createdAt: '2020-01-01 00:00:00' })
      .where(eq(walletEvents.eventKey, orderDebitKey(s1Ord1)));
    await recoverExpiredBalanceOrders(ctx.env);
    const [healedOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, s1Ord1));
    expect(healedOrd.status).toBe('grouping');

    // 模拟第 2 人在截止前 1ms 入团（current_size=2/2, status='open'）但进程在 markGroupBuyCompletedCas 前中断且时间跨过 expires_at
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W14-GB-LATE2',
      publicOrderNo: 'AHQ-W14-GB-LATE2',
      userId: m2.user.id,
      contactEmail: m2.user.email,
      productId: gbProd.id,
      productTitle: gbProd.title,
      specId: 'std',
      specName: '合租位',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 50,
      paymentMethod: 'epay',
      status: 'processing',
    });
    await ctx.db.insert(groupBuyMembers).values({
      sessionId: s1Id,
      userId: m2.user.id,
      orderNo: 'AH-W14-GB-LATE2',
      email: m2.user.email,
      paidAmount: 50,
      promoUsedAmount: 0,
      status: 'paid',
    });
    await ctx.db
      .update(groupBuySessions)
      .set({ currentSize: 2, expiresAt: '2020-01-01 00:00:00' })
      .where(eq(groupBuySessions.id, s1Id));

    // CAS 过期抢锁必须返回 false（禁止把已满员场次打成 expired_refunded）
    expect(await lockExpiredGroupBuyCasRepo(ctx.db, s1Id, new Date().toISOString())).toBe(false);

    const maint1 = await runScheduledGroupBuyMaintenance(ctx.env);
    expect(maint1.expiredSessions).toBe(0);
    const [s1After] = await ctx.db.select().from(groupBuySessions).where(eq(groupBuySessions.id, s1Id));
    expect(s1After.status).toBe('completed');
    const [o1Delivered] = await ctx.db.select().from(orders).where(eq(orders.orderNo, s1Ord1));
    const [o2Delivered] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W14-GB-LATE2'));
    expect(o1Delivered.status).toBe('delivered');
    expect(o2Delivered.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, o1Delivered.orderNo, o1Delivered.deliveredPayload)).toContain(
      'W14-GB-CARD-'
    );

    // B) 3 人团超时未成团：成员 1（余额+推广金+限量券）全额原路退回且回补券；成员 2（账号被物理删除）收敛至 fulfillment_failed 且不会死锁 Cron！
    await ctx.db.update(products).set({ groupBuySize: 3 }).where(eq(products.id, gbProd.id));
    const [gbCoupon] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W14GB10',
        name: '拼团限量券',
        discountType: 'fixed',
        discountValue: 10,
        maxUses: 1,
        usedCount: 0,
        isActive: 1,
      })
      .returning();

    const ghost = await createFundedMember('w14-ghost@example.test', 50, 0);
    const s2Start = await ctx.jsonRequest<{
      order: { order_no: string; group_buy_session: { id: number; code: string } };
    }>('/api/orders', {
      method: 'POST',
      headers: m1.headers,
      body: JSON.stringify({
        product_id: gbProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: m1.user.email,
        payment_method: 'balance',
        coupon_code: 'W14GB10',
        use_promo_balance: true,
        group_buy_mode: 'start',
      }),
    });
    expect(s2Start.status).toBe(200);
    const s2Id = s2Start.data.order.group_buy_session.id;
    const s2Code = s2Start.data.order.group_buy_session.code;

    const [cpnUsed] = await ctx.db.select().from(coupons).where(eq(coupons.id, gbCoupon.id));
    expect(cpnUsed.usedCount).toBe(1);

    const s2JoinGhost = await ctx.jsonRequest<{ order: { order_no: string } }>('/api/orders', {
      method: 'POST',
      headers: ghost.headers,
      body: JSON.stringify({
        product_id: gbProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: ghost.user.email,
        payment_method: 'balance',
        group_buy_mode: 'join',
        group_buy_code: s2Code,
      }),
    });
    expect(s2JoinGhost.status).toBe(200);

    // 模拟幽灵成员账号在超时前被物理清理，且拼团到期
    await ctx.db.delete(users).where(eq(users.id, ghost.user.id));
    await ctx.db
      .update(groupBuySessions)
      .set({ expiresAt: '2020-01-01 00:00:00' })
      .where(eq(groupBuySessions.id, s2Id));

    const maint2 = await runScheduledGroupBuyMaintenance(ctx.env);
    expect(maint2.expiredSessions).toBe(1);
    expect(maint2.refundedMembers).toBe(1);

    const [cpnRestored] = await ctx.db.select().from(coupons).where(eq(coupons.id, gbCoupon.id));
    expect(cpnRestored.usedCount).toBe(0);
    const [m1AfterRefund] = await ctx.db.select().from(users).where(eq(users.id, m1.user.id));
    // m1 初始现金 200 - 第一团 50 = 150；第二团应付 40（推广金 20 + 现金 20）全额退回 -> 现金 150，推广金 20
    expect(m1AfterRefund.balance).toBe(150);
    expect(m1AfterRefund.promoBalance).toBe(20);

    const [ghostOrdAfter] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, s2JoinGhost.data.order.order_no));
    expect(ghostOrdAfter.status).toBe('fulfillment_failed');

    // 二次运行定时巡检必须 0 待退成员，无毒丸死循环重扫
    const maint3 = await runScheduledGroupBuyMaintenance(ctx.env);
    expect(maint3.expiredSessions).toBe(0);
    expect(maint3.refundedMembers).toBe(0);

    // C) 风控 hold_delivery 拦截拼团单后，管理员 approveRiskOrder 必须恢复入团（status='grouping'），严禁按半价直接单人发卡！
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: 'Wave14 拼团风控审核验证' }),
    });
    const heldGb = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>('/api/orders', {
      method: 'POST',
      headers: m2.headers,
      body: JSON.stringify({
        product_id: gbProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: m2.user.email,
        payment_method: 'balance',
        group_buy_mode: 'start',
      }),
    });
    expect(heldGb.status).toBe(200);
    expect(heldGb.data.order.status).toBe('risk_review');

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '解除紧急风控' }),
    });
    const approveGb = await ctx.jsonRequest<{ status: string }>(
      `/api/admin/orders/${heldGb.data.order.order_no}/approve-risk`,
      {
        method: 'POST',
        headers: adminAuth,
        body: JSON.stringify({ note: '拼团放行入团' }),
      }
    );
    expect(approveGb.status).toBe(200);
    expect(approveGb.data.status).toBe('grouping');

    await assertAllFinanceChecksPass();
  });

  it('2. 秒杀高并发双边界防超卖、超时关单后囤链接跨期兑付阻断、上游失败与 awaiting_agent_funding 退款全量回补秒杀及优惠券', async () => {
    // A) 10 并发买家冲击 flash_sale_limit=3 但物理卡密仅 2 张的秒杀商品 -> 仅 2 单成交，flash_sale_sold 严格收敛为 2（第 3 名抢到秒杀额度却无卡密者自动回滚秒杀额度！）
    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w14-flash-race',
        title: 'Wave14 秒杀双边界商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 39,
        flashSaleStartAt: '2020-01-01T00:00:00.000Z',
        flashSaleEndAt: '2099-01-01T00:00:00.000Z',
        flashSaleLimit: 3,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '秒杀版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      { productId: flashProd.id, specId: 'std', cardContent: 'W14-FLASH-C1', status: 'available' },
      { productId: flashProd.id, specId: 'std', cardContent: 'W14-FLASH-C2', status: 'available' },
    ]);

    const buyers = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => createFundedMember(`w14-fb${idx}@example.test`, 100))
    );
    const raceResults = await Promise.all(
      buyers.map((b) =>
        ctx.jsonRequest<{ order?: { order_no: string; status: string } }>('/api/orders', {
          method: 'POST',
          headers: b.headers,
          body: JSON.stringify({
            product_id: flashProd.id,
            spec_id: 'std',
            quantity: 1,
            contact_email: b.user.email,
            payment_method: 'balance',
          }),
        })
      )
    );
    const succeeded = raceResults.filter((r) => r.status === 200 && r.data.order?.status === 'delivered');
    const rejected = raceResults.filter((r) => r.status === 409);
    expect(succeeded).toHaveLength(2);
    expect(rejected).toHaveLength(6);

    const [flashProdAfterRace] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    expect(flashProdAfterRace.flashSaleSold).toBe(2);

    for (let i = 0; i < buyers.length; i++) {
      const [uRow] = await ctx.db.select().from(users).where(eq(users.id, buyers[i].user.id));
      const won = raceResults[i].status === 200 && raceResults[i].data.order?.status === 'delivered';
      expect(uRow.balance).toBe(won ? 61 : 100);
    }

    // B) 超时未付囤秒杀链接跨期兑付阻断：活动期间下单未付 -> 订单超时 expired -> 秒杀活动结束/轮换新场次 -> 迟到网关付款被阻断并自动退回站内余额，新场次秒杀额度零误扣！
    await ctx.db
      .update(products)
      .set({
        flashSaleSold: 0,
        flashSaleLimit: 5,
        flashSaleStartAt: '2026-05-01T10:00:00.000Z',
        flashSaleEndAt: '2099-05-01T10:10:00.000Z',
      })
      .where(eq(products.id, flashProd.id));
    await ctx.db.insert(productCards).values({
      productId: flashProd.id,
      specId: 'std',
      cardContent: 'W14-FLASH-C3',
      status: 'available',
    });

    const hoarder = buyers[2];
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W14-HOARD-01',
      publicOrderNo: 'AHQ-W14-HOARD-01',
      userId: hoarder.user.id,
      contactEmail: hoarder.user.email,
      productId: flashProd.id,
      productTitle: flashProd.title,
      specId: 'std',
      specName: '秒杀版',
      quantity: 1,
      unitPrice: 39,
      totalAmount: 39,
      paymentMethod: 'epay',
      paymentIntentNo: 'PI-W14-HOARD-01',
      status: 'pending_payment',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PI-W14-HOARD-01',
      bizType: 'order',
      bizRef: 'AH-W14-HOARD-01',
      userId: hoarder.user.id,
      provider: 'epay',
      amountCny: 39,
      payAmount: 39,
      status: 'pending',
      fulfillStatus: 'pending',
      expiresAt: '2020-01-01 00:00:00',
      payloadJson: JSON.stringify({
        sandbox_simulated: false,
        fulfillment: {
          specId: 'std',
          stockMode: 'cards',
          deliveryType: 'auto',
          upstreamOnly: false,
          mainUnitPrice: 100,
          isFlashSale: true,
          flashSaleStartAt: '2026-05-01T10:00:00.000Z',
          flashSaleEndAt: '2026-05-01T10:10:00.000Z',
        },
      }),
    });

    // 支付单超时关闭 -> 随后管理员开启第二轮新秒杀场次（flashSaleStartAt 变更）-> 囤单者迟到付款
    expect(await markPaymentIntentExpired(ctx.db, 'PI-W14-HOARD-01')).toBe(true);
    await ctx.db
      .update(products)
      .set({
        flashSalePrice: 69,
        flashSaleStartAt: '2026-06-01T10:00:00.000Z',
        flashSaleEndAt: '2099-06-01T10:10:00.000Z',
        flashSaleLimit: 5,
        flashSaleSold: 0,
      })
      .where(eq(products.id, flashProd.id));

    await ctx.db
      .update(paymentIntents)
      .set({
        status: 'paid',
        fulfillStatus: 'processing',
        providerTradeNo: 'EPAY-LATE-HOARD-01',
        fulfillLeaseToken: 'lease-hoard-01',
        fulfillLeaseUntil: '2099-01-01 00:00:00',
      })
      .where(eq(paymentIntents.intentNo, 'PI-W14-HOARD-01'));
    const [hoardIntentRow] = await ctx.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, 'PI-W14-HOARD-01'));
    await executeFulfillForPaidIntent(ctx.env, mapPaymentIntentRow(hoardIntentRow), 'https://accthub.test');
    expect(await finalizeFulfilledPayment(ctx.db, mapPaymentIntentRow(hoardIntentRow))).toBe(true);

    const [hoardOrderAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W14-HOARD-01'));
    expect(hoardOrderAfter.status).toBe('refunded');
    const [flashProdNewCampaign] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    expect(flashProdNewCampaign.flashSaleSold).toBe(0);

    // C) 上游异步秒杀单 + 限量券进入 upstream_pending 后采购失败转 fulfillment_failed -> 退款必须同时回补秒杀额度与即时优惠券额度！
    const [upFlashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w14-up-flash',
        title: 'Wave14 上游秒杀回补商品',
        basePrice: 120,
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00.000Z',
        flashSaleEndAt: '2099-01-01T00:00:00.000Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '直采版', price: 120 }]),
        isActive: 1,
      })
      .returning();
    const srcRes = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        name: 'Wave14 异步失败源',
        adapter_type: 'mock_sandbox',
        sandbox_mode: 'always_async',
      }),
    });
    await ctx.jsonRequest('/api/admin/upstreams/bindings', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        product_id: upFlashProd.id,
        spec_id: 'std',
        source_id: srcRes.data.id,
        upstream_item_id: 'W14-UP-SKU',
        fulfillment_mode: 'upstream_only',
        priority: 1,
        cached_cost: 30,
        cached_stock: 5,
      }),
    });
    const [upCoupon] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W14UP10',
        name: '上游秒杀限量券',
        discountType: 'fixed',
        discountValue: 10,
        maxUses: 1,
        usedCount: 0,
        isActive: 1,
      })
      .returning();

    const upBuyer = buyers[3];
    const upOrdRes = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>('/api/orders', {
      method: 'POST',
      headers: upBuyer.headers,
      body: JSON.stringify({
        product_id: upFlashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: upBuyer.user.email,
        payment_method: 'balance',
        coupon_code: 'W14UP10',
      }),
    });
    expect(upOrdRes.status).toBe(200);
    expect(upOrdRes.data.order.status).toBe('upstream_pending');
    const upOrderNo = upOrdRes.data.order.order_no;

    // 关键不变量：订单进入 upstream_pending 时，秒杀与优惠券事件凭证严禁被提前删除！
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleKey(upOrderNo))).toBeTruthy();
    expect(await readWalletEvent(ctx.db, balanceOrderCouponKey(upOrderNo))).toBeTruthy();

    // 模拟上游最终拒单失败 -> 推进本地订单至 fulfillment_failed -> 执行退款 -> 秒杀名额与优惠券双双归零回补！
    const [upAttempt] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.productId, upFlashProd.id));
    expect(upAttempt.id).toBeGreaterThan(0);
    const upOrderRows = await ctx.db.query.upstreamOrders.findMany({
      where: (t, { eq: eqOp }) => eqOp(t.localOrderNo, upOrderNo),
    });
    expect(upOrderRows).toHaveLength(1);
    expect(
      await updateUpstreamOrderRepo(ctx.env, upOrderRows[0].id, {
        status: 'failed',
        errorMessage: '上游库存耗尽',
      })
    ).toBe(true);
    await ctx.db
      .update(orders)
      .set({ status: 'fulfillment_failed', upstreamStatus: 'failed', upstreamError: '上游库存耗尽' })
      .where(eq(orders.orderNo, upOrderNo));

    const refundUpRes = await ctx.jsonRequest(`/api/admin/orders/${upOrderNo}/refund`, {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({}),
    });
    expect(refundUpRes.status).toBe(200);

    const [upProdAfterRef] = await ctx.db.select().from(products).where(eq(products.id, upFlashProd.id));
    const [upCpnAfterRef] = await ctx.db.select().from(coupons).where(eq(coupons.id, upCoupon.id));
    expect(upProdAfterRef.flashSaleSold).toBe(0);
    expect(upCpnAfterRef.usedCount).toBe(0);
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleKey(upOrderNo))).toBeUndefined();
    expect(await readWalletEvent(ctx.db, balanceOrderCouponKey(upOrderNo))).toBeUndefined();

    // D) awaiting_agent_funding 订单原路退款：同步回补 $.fulfill_flash_sale_claimed 与 $.fulfill_coupon_id
    await ctx.db.update(products).set({ flashSaleSold: 1 }).where(eq(products.id, upFlashProd.id));
    await ctx.db.update(coupons).set({ usedCount: 1 }).where(eq(coupons.id, upCoupon.id));
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W14-AAF-01',
      publicOrderNo: 'AHQ-W14-AAF-01',
      agentId: 1,
      contactEmail: 'aaf@example.test',
      productId: upFlashProd.id,
      productTitle: upFlashProd.title,
      specId: 'std',
      specName: '直采版',
      quantity: 1,
      unitPrice: 60,
      totalAmount: 50,
      couponCode: 'W14UP10',
      couponDiscount: 10,
      paymentMethod: 'epay',
      settlementMode: 'tenant_direct_collect',
      paymentIntentNo: 'PI-W14-AAF-01',
      status: 'awaiting_agent_funding',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PI-W14-AAF-01',
      bizType: 'order',
      bizRef: 'AH-W14-AAF-01',
      siteAgentId: 1,
      paymentOwnerAgentId: 1,
      settlementMode: 'tenant_direct_collect',
      provider: 'epay',
      currency: 'CNY',
      amountCny: 50,
      payAmount: 50,
      providerTradeNo: 'EPAY-AAF-01',
      status: 'paid',
      fulfillStatus: 'done',
      expiresAt: '2099-01-01 00:00:00',
      payloadJson: JSON.stringify({
        sandbox_simulated: false,
        fulfill_flash_sale_claimed: 1,
        fulfill_coupon_id: upCoupon.id,
      }),
    });
    const reqAafRef = await ctx.jsonRequest('/api/admin/orders/AH-W14-AAF-01/refund', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ route: 'original_payment' }),
    });
    expect(reqAafRef.status).toBe(200);
    const confirmAafRef = await ctx.jsonRequest('/api/admin/orders/AH-W14-AAF-01/refund', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        action: 'confirm',
        route: 'original_payment',
        evidence: {
          originalPayment: 'EPAY-AAF-01',
          amount: 50,
          currency: 'CNY',
          reference: 'REF-EPAY-AAF-001',
        },
      }),
    });
    expect(confirmAafRef.status).toBe(200);
    const [upProdAfterAaf] = await ctx.db.select().from(products).where(eq(products.id, upFlashProd.id));
    const [upCpnAfterAaf] = await ctx.db.select().from(coupons).where(eq(coupons.id, upCoupon.id));
    expect(upProdAfterAaf.flashSaleSold).toBe(0);
    expect(upCpnAfterAaf.usedCount).toBe(0);

    await assertAllFinanceChecksPass();
  });

  it('3. 优惠券跨租户越权改删/核销硬隔离、大小写碰撞防护、0元空耗拦截、8并发抢2张限量券与掉单人工补单核销闭环', async () => {
    await ctx.jsonRequest('/api/admin/saas-policy', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        saas_allow_private_products_global: true,
        saas_allow_own_payment_global: true,
      }),
    });
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        code: 'w14_t1',
        name: 'Wave14 代理',
        levelRank: 1,
        minRecharge: 50,
        discountRate: 0.7,
        allowPrivateProducts: 1,
        allowOwnPayment: 1,
      })
      .returning();

    const agUserA = await createFundedMember('w14-agent-a@example.test', 200);
    const agUserB = await createFundedMember('w14-agent-b@example.test', 200);
    const openA = await ctx.jsonRequest<{ agent: { id: number; slug: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: agUserA.headers,
      body: JSON.stringify({
        target_tier_id: tier.id,
        payment_method: 'balance',
        desired_slug: 'agenta',
        desired_brand_name: '分站A',
      }),
    });
    expect(openA.status).toBe(200);
    const openB = await ctx.jsonRequest<{ agent: { id: number; slug: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: agUserB.headers,
      body: JSON.stringify({
        target_tier_id: tier.id,
        payment_method: 'balance',
        desired_slug: 'agentb',
        desired_brand_name: '分站B',
      }),
    });
    expect(openB.status).toBe(200);
    const agentA = openA.data.agent;
    const agentAHeaders = agUserA.headers;
    const agentBHeaders = agUserB.headers;

    // A) 主站与分站 A 分别创建同名券码 SAME15；大小写重复创建返回 409；非法过期时间返回 400
    const mainCpnRes = await ctx.jsonRequest<{ id: number }>('/api/admin/coupons', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({
        code: 'SAME15',
        name: '主站15元券',
        discount_type: 'fixed',
        discount_value: 15,
        max_uses: 2,
      }),
    });
    expect(mainCpnRes.status).toBe(200);
    const dupMainCpn = await ctx.jsonRequest('/api/admin/coupons', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ code: 'same15', name: '小写重复', discount_type: 'fixed', discount_value: 5 }),
    });
    expect(dupMainCpn.status).toBe(409);

    const badExpAgent = await ctx.jsonRequest('http://agenta.localhost/api/agent/coupons', {
      method: 'POST',
      headers: agentAHeaders,
      body: JSON.stringify({
        code: 'BADEXP',
        name: '坏时间',
        discount_type: 'fixed',
        discount_value: 5,
        expires_at: 'not-a-date',
      }),
    });
    expect(badExpAgent.status).toBe(400);

    const agentACpnRes = await ctx.jsonRequest<{ id: number }>('http://agenta.localhost/api/agent/coupons', {
      method: 'POST',
      headers: agentAHeaders,
      body: JSON.stringify({
        code: 'SAME15',
        name: '分站A专属券',
        discount_type: 'fixed',
        discount_value: 10,
        max_uses: 3,
      }),
    });
    expect(agentACpnRes.status).toBe(201);
    const agentACpnId = agentACpnRes.data.id;

    // 跨租户管理端越权改删拦截：主站管理员改/删分站 A 优惠券必须 404，分站 B 删分站 A 优惠券必须 404！
    const adminMutateSubCpn = await ctx.jsonRequest(`/api/admin/coupons/${agentACpnId}`, {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({ is_active: 0 }),
    });
    expect(adminMutateSubCpn.status).toBe(404);
    const adminDeleteSubCpn = await ctx.jsonRequest(`/api/admin/coupons/${agentACpnId}`, {
      method: 'DELETE',
      headers: adminAuth,
    });
    expect(adminDeleteSubCpn.status).toBe(404);
    const agentBDeleteACpn = await ctx.jsonRequest(
      `http://agentb.localhost/api/agent/coupons/${agentACpnId}`,
      {
        method: 'DELETE',
        headers: agentBHeaders,
      }
    );
    expect(agentBDeleteACpn.status).toBe(404);

    // 分站 B 前台校验 SAME15 必须 404（既不能蹭主站券，也不能蹭分站 A 券）
    const validateOnB = await ctx.jsonRequest('http://agentb.localhost/api/storefront/coupons/validate', {
      method: 'POST',
      body: JSON.stringify({ code: 'SAME15', subtotal: 100 }),
    });
    expect(validateOnB.status).toBe(404);

    // B) 分站 A 私有商品尝试开启拼团下单必须被 403 资金隔离防火墙拦截
    const [privProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: agentA.id,
        productSource: 'agent_private',
        categoryId: catId,
        slug: 'w14-agent-priv-gb',
        title: '分站私有误开拼团商品',
        basePrice: 80,
        stockMode: 'manual',
        manualStock: 10,
        groupBuyEnabled: 1,
        groupBuySize: 2,
        groupBuyPrice: 40,
        specsJson: JSON.stringify([{ id: 'std', name: '标准', price: 80 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(tenantPaymentPlugins).values({
      ownerAgentId: agentA.id,
      pluginId: 'epay',
      enabled: 1,
      configJson: JSON.stringify({ api_url: 'https://epay.example.test', pid: '1001', key: 'sec' }),
    });
    const pwdHashSub = await hashPassword('Wave14Pass!');
    const [subBuyerUser] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: agentA.id,
        email: 'w14-subbuyer@example.test',
        displayName: 'subbuyer',
        passwordHash: pwdHashSub,
      })
      .returning();
    const subBuyerLogin = await ctx.jsonRequest<{ token: string }>('http://agenta.localhost/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: subBuyerUser.email, password: 'Wave14Pass!' }),
    });
    expect(subBuyerLogin.status).toBe(200);
    const privGbAttempt = await ctx.jsonRequest('http://agenta.localhost/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${subBuyerLogin.data.token}` },
      body: JSON.stringify({
        product_id: privProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: subBuyerUser.email,
        payment_method: 'epay',
        group_buy_mode: 'start',
      }),
    });
    expect(privGbAttempt.status).toBe(403);

    // C) 0.01 元极微额商品叠加优惠券产生 0 元折扣时必须 400 拒绝，严禁白白消耗券次数！
    const [pennyProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w14-penny',
        title: '一分钱测试品',
        basePrice: 0.01,
        stockMode: 'manual',
        manualStock: 50,
        specsJson: JSON.stringify([{ id: 'std', name: '一分', price: 0.01 }]),
        isActive: 1,
      })
      .returning();
    const pennyBuyer = await createFundedMember('w14-penny@example.test', 50);
    const pennyAttempt = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: pennyBuyer.headers,
      body: JSON.stringify({
        product_id: pennyProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: pennyBuyer.user.email,
        payment_method: 'balance',
        coupon_code: 'SAME15',
      }),
    });
    expect(pennyAttempt.status).toBe(400);
    const [mainCpnUntouched] = await ctx.db.select().from(coupons).where(eq(coupons.id, mainCpnRes.data.id));
    expect(mainCpnUntouched.usedCount).toBe(0);

    // D) 8 并发买家争抢主站 SAME15（max_uses=2）-> 严格仅 2 单核销成功，6 单 409 回滚资金，且分站 A 同名 SAME15 的 used_count 仍为 0！
    const [stdProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        slug: 'w14-cpn-race',
        title: 'Wave14 抢券商品',
        basePrice: 50,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准', price: 50 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values(
      Array.from({ length: 10 }, (_, idx) => ({
        productId: stdProd.id,
        specId: 'std',
        cardContent: `W14-CPN-CARD-${idx}`,
        status: 'available',
      }))
    );

    const cpnBuyers = await Promise.all(
      Array.from({ length: 8 }, (_, idx) => createFundedMember(`w14-cb${idx}@example.test`, 100))
    );
    const cpnRace = await Promise.all(
      cpnBuyers.map((b) =>
        ctx.jsonRequest<{ order?: { status: string; total_amount: number } }>('/api/orders', {
          method: 'POST',
          headers: b.headers,
          body: JSON.stringify({
            product_id: stdProd.id,
            spec_id: 'std',
            quantity: 1,
            contact_email: b.user.email,
            payment_method: 'balance',
            coupon_code: 'SAME15',
          }),
        })
      )
    );
    expect(cpnRace.filter((r) => r.status === 200)).toHaveLength(2);
    expect(cpnRace.filter((r) => r.status === 400 || r.status === 409)).toHaveLength(6);

    for (let i = 0; i < cpnBuyers.length; i++) {
      const [uRow] = await ctx.db.select().from(users).where(eq(users.id, cpnBuyers[i].user.id));
      expect(uRow.balance).toBe(cpnRace[i].status === 200 ? 65 : 100);
    }

    const [mainCpnAfterRace] = await ctx.db.select().from(coupons).where(eq(coupons.id, mainCpnRes.data.id));
    const [agentACpnAfterRace] = await ctx.db.select().from(coupons).where(eq(coupons.id, agentACpnId));
    expect(mainCpnAfterRace.usedCount).toBe(2);
    expect(agentACpnAfterRace.usedCount).toBe(0);

    // SQL 层跨租户硬守卫验证：主站订单即使直接调用 claimDirectOrderCoupon 传入分站 A 优惠券 ID，也必须被 SQL owner_agent_id 守卫拒绝！
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W14-CROSS-TENANT-GUARD',
      publicOrderNo: 'AHQ-W14-CROSS-TENANT-GUARD',
      contactEmail: 'cross@example.test',
      productId: stdProd.id,
      productTitle: stdProd.title,
      specId: 'std',
      specName: '标准',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 40,
      paymentMethod: 'demo_instant',
      status: 'processing',
    });
    expect(await claimDirectOrderCoupon(ctx.db, 'AH-W14-CROSS-TENANT-GUARD', agentACpnId)).toBe(false);
    await rollbackDirectOrderCoupon(ctx.db, 'AH-W14-CROSS-TENANT-GUARD');
    const [agentACpnStillZero] = await ctx.db.select().from(coupons).where(eq(coupons.id, agentACpnId));
    expect(agentACpnStillZero.usedCount).toBe(0);

    // E) 掉单人工补单 manualConfirmAdminOrder 严格核销优惠券防超发：1 张限量券（max_uses=1）面对两笔 pending_payment 掉单，首单补单成功（used_count=1），次单补单 409 拒绝！
    const [dropCpn] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W14DROP1',
        name: '掉单单次券',
        discountType: 'fixed',
        discountValue: 10,
        maxUses: 1,
        usedCount: 0,
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(orders).values([
      {
        orderNo: 'AH-W14-DROP-1',
        publicOrderNo: 'AHQ-W14-DROP-1',
        contactEmail: 'drop1@example.test',
        productId: stdProd.id,
        productTitle: stdProd.title,
        specId: 'std',
        specName: '标准',
        quantity: 1,
        unitPrice: 50,
        totalAmount: 40,
        couponCode: 'W14DROP1',
        couponDiscount: 10,
        paymentMethod: 'epay',
        status: 'pending_payment',
      },
      {
        orderNo: 'AH-W14-DROP-2',
        publicOrderNo: 'AHQ-W14-DROP-2',
        contactEmail: 'drop2@example.test',
        productId: stdProd.id,
        productTitle: stdProd.title,
        specId: 'std',
        specName: '标准',
        quantity: 1,
        unitPrice: 50,
        totalAmount: 40,
        couponCode: 'W14DROP1',
        couponDiscount: 10,
        paymentMethod: 'epay',
        status: 'pending_payment',
      },
    ]);

    const manual1 = await ctx.jsonRequest('/api/admin/orders/AH-W14-DROP-1/manual-confirm', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ note: '线下核账补单1' }),
    });
    expect(manual1.status).toBe(200);
    const [dropCpnMid] = await ctx.db.select().from(coupons).where(eq(coupons.id, dropCpn.id));
    expect(dropCpnMid.usedCount).toBe(1);

    const manual2 = await ctx.jsonRequest('/api/admin/orders/AH-W14-DROP-2/manual-confirm', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ note: '线下核账补单2超限应被拒' }),
    });
    expect(manual2.status).toBe(409);
    const [dropOrd2After] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W14-DROP-2'));
    expect(dropOrd2After.status).toBe('pending_payment');

    await assertAllFinanceChecksPass();
  });

  it('4. AdminUpstreamPanel 与 ProductEditorDrawer 首屏直出与按需拆包产物边界守卫（切断 vendor-zod / RichTextEditor / ProductPreviewView / UpstreamSourceDrawer 急切加载）', () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    queryClient.setQueryData(queryKeys.upstreamSources(), {
      sources: [
        {
          id: 1,
          name: '主力异次元货源',
          adapter_type: 'acgfaka',
          auth_mode: 'acgfaka_sign',
          app_id: '10001',
          base_url: 'https://up.example.test/api',
          order_url: '',
          query_order_url: '',
          balance_url: '',
          proxy_relay_url: '',
          auth_header: 'Authorization',
          auth_prefix: 'Bearer ',
          field_mapping: {},
          filter_rules: {},
          pricing_rules: { markup_percent: 20 },
          order_template: { method: 'POST', content_type: 'json' },
          response_mapping: {},
          out_of_stock_action: 'mark_sold_out',
          auto_republish_on_restock: 1,
          default_category_id: 1,
          sync_interval_minutes: 15,
          auto_sync_enabled: 1,
          low_balance_threshold: 50,
          cached_balance: 380,
          last_balance_at: null,
          last_synced_at: null,
          last_sync_status: 'idle',
          last_sync_message: '',
          sandbox_mode: 'normal',
          status: 'active',
          has_api_key: true,
          has_api_secret: true,
          has_webhook_secret: false,
          has_proxy_relay_token: false,
          total_items: 12,
          active_bindings: 4,
          sold_out_items: 1,
        },
      ],
      logs: [],
      summary: { pending_orders: 2, failed_orders: 1 },
    });
    queryClient.setQueryData(queryKeys.upstreamBindings(), { bindings: [] });

    const upstreamHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(AdminUpstreamPanel, {
            categories: [{ id: 1, name: 'AI 订阅' }],
            onStorefrontUpdated: () => undefined,
            showToast: () => undefined,
          })
        )
      )
    );
    expect(upstreamHtml).toContain('主力异次元货源');
    expect(upstreamHtml).toContain('异次元协议');
    expect(upstreamHtml).toContain('(3)'); // pending_orders(2) + failed_orders(1) 直接来自 sources summary，无需急切请求 ledger
    expect(upstreamHtml).not.toContain('UPSTREAM CONNECTOR ENGINE');

    const drawerHtml = renderToStaticMarkup(
      createElement(
        I18nProvider,
        null,
        createElement(
          QueryClientProvider,
          { client: queryClient },
          createElement(ProductEditorDrawer, {
            open: true,
            isSuperAdmin: true,
            categories: [{ id: 1, name: 'AI 订阅' }],
            agentTiers: [{ name: '联创合伙人', discount_rate: 0.72 }],
            product: {
              id: 88,
              category_id: 1,
              slug: 'claude-max',
              title: 'Claude Max 独享年付',
              title_en: 'Claude Max',
              subtitle: '秒级自动发货',
              subtitle_en: '',
              icon_key: 'claude',
              accent_color: '#D97757',
              delivery_type: 'auto',
              tags: ['Claude', '独享'],
              base_price: 200,
              original_price: 260,
              cost_price: 120,
              stock_mode: 'cards',
              manual_stock: 0,
              seat_total: 0,
              seat_used: 0,
              summary_markdown: '',
              detail_markdown: '<p>detail</p>',
              risk_notice: '',
              warranty_type: 'full_period',
              warranty_days: 30,
              warranty_summary: '30天质保',
              faq: [],
              custom_fields: [],
              specs: [{ id: 'y1', name: '年付版', price: 200 }],
              is_featured: 1,
              is_active: 1,
              sort_order: 1,
            },
            onClose: () => undefined,
            onSave: async () => undefined,
          })
        )
      )
    );
    expect(drawerHtml).toContain('Claude Max 独享年付');
    expect(drawerHtml).toContain('EDIT ITEM #88');

    // 校验构建产物真实分包体积与静态导入边界（若存在 dist/client/assets）
    const assetsDir = path.resolve(process.cwd(), 'dist/client/assets');
    if (fs.existsSync(assetsDir)) {
      const files = fs.readdirSync(assetsDir);
      const findChunk = (prefix: string) =>
        files.find((f) => f.startsWith(`${prefix}-`) && f.endsWith('.js'));

      const upstreamChunk = findChunk('AdminUpstreamPanel');
      const editorChunk = findChunk('ProductEditorDrawer');
      expect(upstreamChunk).toBeTruthy();
      expect(editorChunk).toBeTruthy();

      expect(findChunk('UpstreamCatalogTab')).toBeTruthy();
      expect(findChunk('UpstreamSourceDrawer')).toBeTruthy();
      expect(findChunk('UpstreamLedgerTab')).toBeTruthy();
      expect(findChunk('UpstreamLogsTab')).toBeTruthy();
      expect(findChunk('UpstreamJsonDrawer')).toBeTruthy();

      expect(findChunk('ProductSpecsSection')).toBeTruthy();
      expect(findChunk('ProductMarketingSection')).toBeTruthy();
      expect(findChunk('ProductFormsFaqSection')).toBeTruthy();
      expect(findChunk('ProductContentFormsSection')).toBeTruthy();
      expect(findChunk('ProductAiAssistantPanel')).toBeTruthy();
      expect(findChunk('ProductPreviewView')).toBeTruthy();

      const upstreamBuf = fs.readFileSync(path.join(assetsDir, upstreamChunk as string));
      const editorBuf = fs.readFileSync(path.join(assetsDir, editorChunk as string));
      expect(upstreamBuf.length / 1000).toBeLessThan(35);
      expect(editorBuf.length / 1000).toBeLessThan(40);

      const upstreamCode = upstreamBuf.toString('utf8');
      expect(upstreamCode).not.toContain('UPSTREAM CONNECTOR ENGINE');

      const editorCode = editorBuf.toString('utf8');
      expect(editorCode).not.toContain('vendor-zod');
      const staticImports = [...editorCode.matchAll(/from"\.\/([^"]+)"/g)].map((m) => m[1]);
      expect(staticImports.join(',')).not.toMatch(/vendor-zod|RichTextEditor|ProductPreviewView|purify\.es/);
    }
  });
});
