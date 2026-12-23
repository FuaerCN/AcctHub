import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, it } from 'vitest';
import {
  categories,
  categoryGroups,
  coupons,
  groupBuyMembers,
  groupBuySessions,
  orderRefunds,
  orders,
  paymentIntents,
  productCards,
  products,
  productUpstreamBindings,
  promoTransactions,
  upstreamOrders,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { readWalletEvent, walletEventKey } from '../../worker/domains/account/wallet-event.repo';
import { commitPaidGroupBuyOrder } from '../../worker/domains/commerce/group-buy.service';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import {
  balanceOrderFlashSaleKey,
  balanceOrderRiskFlashSaleKey,
} from '../../worker/domains/orders/orders.balance-recovery.repo';
import { postBalanceOrderDebit } from '../../worker/domains/orders/orders.wallet.repo';
import { lockPendingOrderPaidAtomic } from '../../worker/domains/payment/payment.order.repo';
import {
  executeFulfillForPaidIntent,
  finalizeFulfilledPayment,
} from '../../worker/domains/payment/payment.recovery';
import { mapPaymentIntentRow } from '../../worker/domains/payment/payment.repo';
import {
  executeUpstreamProcurement,
  pollSingleUpstreamOrder,
} from '../../worker/domains/upstream/upstream.fulfillment.service';
import { updateUpstreamOrderRepo } from '../../worker/domains/upstream/upstream.orders.repo';
import { signUpstreamParams } from '../../worker/domains/upstream/upstream.signer';
import { hashPassword } from '../../worker/infra/auth-crypto';
import { readDeliveryPayload } from '../../worker/infra/credential-storage';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 3 极限对抗集成测试：上游签名回执幂等、拼团高并发防幽灵满团与秒杀/库存退款原子回补', () => {
  let ctx: TestAppContext | null = null;

  afterEach(() => {
    resetRateLimitBucketsForTest();
    ctx?.close();
    ctx = null;
  });

  async function assertAllSevenFinanceChecksPass(appCtx: TestAppContext) {
    const recon = await getFinanceReconciliation(appCtx.env, '30');
    for (const check of recon.integrity_checks) {
      expect(check.passed, `${check.key}: ${check.detail}`).toBe(true);
      expect(check.count, `${check.key} count`).toBe(0);
    }
  }

  it('1. 上游签名回执防重放绕过、Form 表单 + sha256= 兼容、failed 终态激活、异步扣 cached_stock 与重入直出卡密', async () => {
    ctx = createTestApp();
    const adminHeaders = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w3-up-grp', name: 'Wave3 上游组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w3-up-cat', name: 'Wave3 上游类', sortOrder: 1 })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w3-upstream-prod',
        title: 'Wave3 异步上游商品',
        basePrice: 120,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 120 }]),
        isActive: 1,
      })
      .returning();

    const whSecret = 'w3_wh_hmac_secret_key_9988';
    const sAsync = await ctx.jsonRequest<{ id: number }>('/api/admin/upstreams', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        name: 'Wave3 异步主源',
        adapter_type: 'mock_sandbox',
        sandbox_mode: 'always_async',
        webhook_secret: whSecret,
      }),
    });
    expect(sAsync.status).toBe(200);
    const sourceId = sAsync.data.id;

    await ctx.jsonRequest('/api/admin/upstreams/bindings', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        source_id: sourceId,
        upstream_item_id: 'SKU-W3-ASYNC',
        fulfillment_mode: 'upstream_only',
        priority: 1,
        cached_cost: 60,
        cached_stock: 10,
      }),
    });

    // 1) 创建首笔异步上游单，验证畸形/数组 JSON 返回 400、时间戳篡改绕过返回 401、Form 表单 + sha256= 回调成功出卡且扣减 cached_stock
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W3-UP-001',
      publicOrderNo: 'AHQ-W3-UP-001',
      contactEmail: 'up1@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'epay',
      status: 'upstream_pending',
    });

    const proc1 = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: 'AH-W3-UP-001',
      productId: prod.id,
      specId: 'std',
      quantity: 1,
      contactEmail: 'up1@example.test',
      originUrl: 'https://accthub.test',
    });
    expect(proc1.status).toBe('upstream_pending');

    // JSON 数组请求体必须 400 拒绝
    const arrayBodyRes = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(['not-an-object']),
    });
    expect(arrayBodyRes.status).toBe(400);

    // 攻击向量 A：正文携带 20 分钟前过期 timestamp（签名合法），攻击者伪造新鲜 X-Webhook-Timestamp 企图绕过重放检查 -> 401
    const expiredTs = String(Math.floor(Date.now() / 1000) - 1200);
    const freshTs = String(Math.floor(Date.now() / 1000));
    const replayBypassPayload: Record<string, unknown> = {
      out_trade_no: 'AH-W3-UP-001-A1',
      status: 'succeeded',
      cards: 'BYPASS-CARD-1',
      timestamp: expiredTs,
    };
    replayBypassPayload.sign = await signUpstreamParams('hmac_sha256', replayBypassPayload, whSecret);
    const bypassAttemptA = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Timestamp': freshTs,
      },
      body: JSON.stringify(replayBypassPayload),
    });
    expect(bypassAttemptA.status).toBe(401);

    // 攻击向量 B：正文不含 timestamp 的旧签名报文，攻击者擅自附加未签名的 X-Webhook-Timestamp 头部 -> 401
    const unsignedHeaderPayload: Record<string, unknown> = {
      out_trade_no: 'AH-W3-UP-001-A1',
      status: 'succeeded',
      cards: 'BYPASS-CARD-2',
    };
    const sigWithoutTs = await signUpstreamParams('hmac_sha256', unsignedHeaderPayload, whSecret);
    const bypassAttemptB = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Webhook-Timestamp': freshTs,
        'X-Webhook-Signature': `sha256=${sigWithoutTs}`,
      },
      body: JSON.stringify(unsignedHeaderPayload),
    });
    expect(bypassAttemptB.status).toBe(401);

    // 正向验证：使用 application/x-www-form-urlencoded + X-Webhook-Timestamp（纳入签名域）+ X-Webhook-Signature: sha256=...
    const formFields: Record<string, string> = {
      out_trade_no: 'AH-W3-UP-001-A1',
      trade_no: 'UP-TRADE-FORM-01',
      status: 'succeeded',
      cards: 'W3-FORM-CARD-SECRET-01',
      cost: '60',
    };
    const formSig = await signUpstreamParams('hmac_sha256', { ...formFields, timestamp: freshTs }, whSecret);
    const formBody = new URLSearchParams(formFields).toString();
    const okFormWh = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Webhook-Timestamp': freshTs,
        'X-Webhook-Signature': `sha256=${formSig}`,
      },
      body: formBody,
    });
    expect(okFormWh.status).toBe(200);

    // 验证订单已交付且 cached_stock 从 10 精确扣减为 9；重复重放同一回调幂等不双扣（仍为 9）
    const [ord1After] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W3-UP-001'));
    expect(ord1After.status).toBe('delivered');
    expect(await readDeliveryPayload(ctx.env, ord1After.orderNo, ord1After.deliveredPayload)).toBe(
      'W3-FORM-CARD-SECRET-01'
    );
    const [bindingAfter1] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.productId, prod.id));
    expect(bindingAfter1.cachedStock).toBe(9);

    const dupWh = await ctx.request(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        'X-Webhook-Timestamp': freshTs,
        'X-Webhook-Signature': `sha256=${formSig}`,
      },
      body: formBody,
    });
    expect(dupWh.status).toBe(200);
    const [bindingAfterDup] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.productId, prod.id));
    expect(bindingAfterDup.cachedStock).toBe(9);

    // 验证 executeUpstreamProcurement 重入命中已 succeeded 的采购记录时直接解密返回 delivered + 完整卡密
    const replayOutcome = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: 'AH-W3-UP-001',
      productId: prod.id,
      specId: 'std',
      quantity: 1,
      contactEmail: 'up1@example.test',
      originUrl: 'https://accthub.test',
    });
    expect(replayOutcome.status).toBe('delivered');
    expect(replayOutcome.cards).toEqual(['W3-FORM-CARD-SECRET-01']);

    // 2) 验证上游 status: 'failed' 回调激活（推进 fulfillment_failed）、历史 failed 退款不阻塞换源重试、进行中退款拦截重试，且旧尝试迟到 failed 不误杀活跃新尝试
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W3-UP-002',
      publicOrderNo: 'AHQ-W3-UP-002',
      contactEmail: 'up2@example.test',
      productId: prod.id,
      productTitle: prod.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 120,
      totalAmount: 120,
      paymentMethod: 'epay',
      status: 'upstream_pending',
    });
    const proc2 = await executeUpstreamProcurement(ctx.env, {
      localOrderNo: 'AH-W3-UP-002',
      productId: prod.id,
      specId: 'std',
      quantity: 1,
      contactEmail: 'up2@example.test',
      originUrl: 'https://accthub.test',
    });
    expect(proc2.status).toBe('upstream_pending');

    const failPayload: Record<string, unknown> = {
      out_trade_no: 'AH-W3-UP-002-A1',
      status: 'failed',
      msg: '上游库存临时售罄',
      timestamp: freshTs,
    };
    failPayload.sign = await signUpstreamParams('hmac_sha256', failPayload, whSecret);
    const failWh = await ctx.jsonRequest<{ status: string }>(`/api/webhooks/upstream/${sourceId}`, {
      method: 'POST',
      body: JSON.stringify(failPayload),
    });
    expect(failWh.status).toBe(200);
    expect(failWh.data.status).toBe('failed');
    const [ord2Failed] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W3-UP-002'));
    expect(ord2Failed.status).toBe('fulfillment_failed');

    // 若存在 pending 态活跃退款，换源重试必须被 409 拒绝
    await ctx.db.insert(orderRefunds).values({
      orderNo: 'AH-W3-UP-002',
      operationId: 'op-w3-active-ref',
      siteAgentId: 0,
      mode: 'automatic',
      route: 'original_payment',
      status: 'pending',
      provider: 'stripe',
      originalPayment: 'cs_live_w3_002',
      currency: 'CNY',
      amount: 120,
      amountCny: 120,
    });
    const blockedRetry = await ctx.jsonRequest('/api/admin/upstreams/local-orders/AH-W3-UP-002/retry', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(blockedRetry.status).toBe(409);

    // 当该退款记录已终结为 failed 时，换源重试应成功解封并创建 A2 进入 upstream_pending
    await ctx.db
      .update(orderRefunds)
      .set({ status: 'failed' })
      .where(eq(orderRefunds.orderNo, 'AH-W3-UP-002'));
    const okRetry = await ctx.jsonRequest<{ status: string }>(
      '/api/admin/upstreams/local-orders/AH-W3-UP-002/retry',
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      }
    );
    expect(okRetry.status).toBe(200);
    expect(okRetry.data.status).toBe('upstream_pending');

    // 模拟 A1 被再次轮询（已有活跃 A2），不得把本地订单从 upstream_pending 误杀回 fulfillment_failed
    expect(proc2.upstreamOrderRowId).toBeTruthy();
    await pollSingleUpstreamOrder(ctx.env, Number(proc2.upstreamOrderRowId), 'https://accthub.test');
    const [ord2StillPending] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W3-UP-002'));
    expect(ord2StillPending.status).toBe('upstream_pending');

    // 同时验证手动将 A2 更新为 succeeded 时 cached_stock 从 9 变为 8
    const [a2Row] = await ctx.db
      .select()
      .from(upstreamOrders)
      .where(eq(upstreamOrders.idempotencyOutTradeNo, 'AH-W3-UP-002-A2'));
    expect(a2Row).toBeTruthy();
    await updateUpstreamOrderRepo(ctx.env, a2Row.id, {
      status: 'succeeded',
      upstreamOrderNo: 'UP-A2-OK',
      cardsJson: JSON.stringify(['CARD-A2']),
    });
    const [bindingAfterA2] = await ctx.db
      .select()
      .from(productUpstreamBindings)
      .where(eq(productUpstreamBindings.productId, prod.id));
    expect(bindingAfterA2.cachedStock).toBe(8);

    await assertAllSevenFinanceChecksPass(ctx);
  });

  it('2. 拼团高并发同用户双单零幽灵满团、崩溃重入零自杀误退、异步收银台 grouping 重复回调幂等与成团后退款状态同步', async () => {
    ctx = createTestApp();
    const adminHeaders = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w3-gb-grp', name: 'Wave3 拼团组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w3-gb-cat', name: 'Wave3 拼团类', sortOrder: 1 })
      .returning();
    const [gbProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w3-gb-3p',
        title: '3人高并发拼团车位',
        basePrice: 90,
        stockMode: 'cards',
        groupBuyEnabled: 1,
        groupBuySize: 3,
        groupBuyPrice: 30,
        groupBuyHours: 12,
        specsJson: JSON.stringify([{ id: 'std', name: '席位', price: 90 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      { productId: gbProd.id, specId: 'std', cardContent: 'W3-GB-CARD-1', status: 'available' },
      { productId: gbProd.id, specId: 'std', cardContent: 'W3-GB-CARD-2', status: 'available' },
      { productId: gbProd.id, specId: 'std', cardContent: 'W3-GB-CARD-3', status: 'available' },
    ]);

    const pwd = await hashPassword('GbPass123!');
    const [leader, joiner, third] = await ctx.db
      .insert(users)
      .values([
        {
          siteAgentId: 0,
          email: 'w3-leader@example.test',
          displayName: 'Leader',
          passwordHash: pwd,
          balance: 0,
        },
        {
          siteAgentId: 0,
          email: 'w3-joiner@example.test',
          displayName: 'Joiner',
          passwordHash: pwd,
          balance: 0,
          promoBalance: 10,
        },
        {
          siteAgentId: 0,
          email: 'w3-third@example.test',
          displayName: 'Third',
          passwordHash: pwd,
          balance: 0,
        },
      ])
      .returning();
    for (const u of [leader, joiner, third]) {
      await ctx.jsonRequest(`/api/admin/members/${u.id}/adjust-balance`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ amount: 100, reason: 'Wave3 拼团测试初始注资' }),
      });
    }
    await ctx.db.insert(promoTransactions).values({
      userId: joiner.id,
      type: 'reward',
      amount: 10,
      balanceAfter: 10,
      refNo: 'W3-INIT-PROMO',
      note: '初始推广金',
    });

    // 1) 团长通过在线异步支付开团（1/3），并验证重复支付履约重入（grouping 状态）幂等返回不报错
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W3-GB-LEADER',
      publicOrderNo: 'AHQ-W3-GB-LEADER',
      userId: leader.id,
      contactEmail: leader.email,
      productId: gbProd.id,
      productTitle: gbProd.title,
      specId: 'std',
      specName: '席位',
      quantity: 1,
      unitPrice: 30,
      totalAmount: 30,
      paymentMethod: 'epay',
      paymentIntentNo: 'PI-W3-GB-LEADER',
      status: 'pending_payment',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PI-W3-GB-LEADER',
      bizType: 'order',
      bizRef: 'AH-W3-GB-LEADER',
      userId: leader.id,
      provider: 'epay',
      amountCny: 30,
      payAmount: 30,
      providerTradeNo: 'EPAY-GB-L1',
      status: 'paid',
      fulfillStatus: 'processing',
      fulfillLeaseToken: 'lease-gb-l1',
      fulfillLeaseUntil: '2099-01-01 00:00:00',
      expiresAt: '2099-01-01 00:00:00',
      payloadJson: JSON.stringify({
        sandbox_simulated: false,
        fulfillment: {
          specId: 'std',
          stockMode: 'cards',
          deliveryType: 'auto',
          upstreamOnly: false,
          mainUnitPrice: 30,
          groupBuyMode: 'start',
        },
      }),
    });
    const [leaderIntent] = await ctx.db
      .select()
      .from(paymentIntents)
      .where(eq(paymentIntents.intentNo, 'PI-W3-GB-LEADER'));
    const mappedLeaderIntent = mapPaymentIntentRow(leaderIntent);

    await executeFulfillForPaidIntent(ctx.env, mappedLeaderIntent, 'https://accthub.test');
    const [leaderOrdAfter1] = await ctx.db.select().from(orders).where(eq(orders.orderNo, 'AH-W3-GB-LEADER'));
    expect(leaderOrdAfter1.status).toBe('grouping');

    // 网关重复回调与补偿重入：grouping 订单必须被识别为 alreadyCompleted: true 而非抛 409
    const lockAgain = await lockPendingOrderPaidAtomic(ctx.db, 'AH-W3-GB-LEADER', {
      allowProcessingRecovery: true,
    });
    expect(lockAgain.alreadyCompleted).toBe(true);
    await expect(
      executeFulfillForPaidIntent(ctx.env, mappedLeaderIntent, 'https://accthub.test', {
        allowProcessingRecovery: true,
      })
    ).resolves.toBeUndefined();
    expect(await finalizeFulfilledPayment(ctx.db, mappedLeaderIntent)).toBe(true);

    const [sessionAfterLeader] = await ctx.db.select().from(groupBuySessions);
    expect(sessionAfterLeader.currentSize).toBe(1);
    const gbCode = sessionAfterLeader.code;

    // 2) 高并发对抗：同一用户 joiner 同时发起两笔已扣款的 processing 参团单并发冲击 commitPaidGroupBuyOrder
    await ctx.db.insert(orders).values([
      {
        orderNo: 'AH-W3-GB-DUP-1',
        publicOrderNo: 'AHQ-W3-GB-DUP-1',
        userId: joiner.id,
        contactEmail: joiner.email,
        productId: gbProd.id,
        productTitle: gbProd.title,
        specId: 'std',
        specName: '席位',
        quantity: 1,
        unitPrice: 30,
        totalAmount: 30,
        paymentMethod: 'balance',
        status: 'processing',
      },
      {
        orderNo: 'AH-W3-GB-DUP-2',
        publicOrderNo: 'AHQ-W3-GB-DUP-2',
        userId: joiner.id,
        contactEmail: joiner.email,
        productId: gbProd.id,
        productTitle: gbProd.title,
        specId: 'std',
        specName: '席位',
        quantity: 1,
        unitPrice: 30,
        totalAmount: 30,
        paymentMethod: 'balance',
        status: 'processing',
      },
    ]);
    expect(
      await postBalanceOrderDebit(ctx.db, {
        orderNo: 'AH-W3-GB-DUP-1',
        userId: joiner.id,
        amount: 30,
        note: '参团扣款1',
      })
    ).toBe(true);
    expect(
      await postBalanceOrderDebit(ctx.db, {
        orderNo: 'AH-W3-GB-DUP-2',
        userId: joiner.id,
        amount: 30,
        note: '参团扣款2',
      })
    ).toBe(true);

    const [dupRes1, dupRes2] = await Promise.all([
      commitPaidGroupBuyOrder(ctx.env, ctx.db, {
        siteAgentId: 0,
        product: gbProd,
        specId: 'std',
        orderNo: 'AH-W3-GB-DUP-1',
        user: { id: joiner.id, displayName: joiner.displayName, email: joiner.email },
        contactEmail: joiner.email,
        paidAmount: 30,
        promoUsedAmount: 0,
        mode: 'join',
        groupBuyCode: gbCode,
        originUrl: 'https://accthub.test',
      }),
      commitPaidGroupBuyOrder(ctx.env, ctx.db, {
        siteAgentId: 0,
        product: gbProd,
        specId: 'std',
        orderNo: 'AH-W3-GB-DUP-2',
        user: { id: joiner.id, displayName: joiner.displayName, email: joiner.email },
        contactEmail: joiner.email,
        paidAmount: 30,
        promoUsedAmount: 0,
        mode: 'join',
        groupBuyCode: gbCode,
        originUrl: 'https://accthub.test',
      }),
    ]);

    // 严格仅 1 笔成功入团、1 笔被识别为冲突自动全额退回 ¥30，且 current_size 精确为 2（不会幽灵满团变为 3）！
    expect([dupRes1.refundedOnJoinConflict, dupRes2.refundedOnJoinConflict].sort()).toEqual([false, true]);
    const winnerOrderNo = !dupRes1.refundedOnJoinConflict ? 'AH-W3-GB-DUP-1' : 'AH-W3-GB-DUP-2';
    const loserOrderNo = dupRes1.refundedOnJoinConflict ? 'AH-W3-GB-DUP-1' : 'AH-W3-GB-DUP-2';

    const [sessionMid] = await ctx.db
      .select()
      .from(groupBuySessions)
      .where(eq(groupBuySessions.id, sessionAfterLeader.id));
    expect(sessionMid.currentSize).toBe(2);
    expect(sessionMid.status).toBe('open');

    const membersMid = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.sessionId, sessionAfterLeader.id));
    expect(membersMid).toHaveLength(2);

    const [loserOrd] = await ctx.db.select().from(orders).where(eq(orders.orderNo, loserOrderNo));
    expect(loserOrd.status).toBe('refunded');
    const [joinerAfterDup] = await ctx.db.select().from(users).where(eq(users.id, joiner.id));
    expect(joinerAfterDup.balance).toBe(70); // 100 - 30 - 30 + 30 = 70

    // 3) 模拟崩溃重入：将胜出订单状态人工重置回 processing 并重调 commitPaidGroupBuyOrder，验证幂等恢复为 grouping 而不会自杀退款！
    await ctx.db.update(orders).set({ status: 'processing' }).where(eq(orders.orderNo, winnerOrderNo));
    const retryWinner = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: gbProd,
      specId: 'std',
      orderNo: winnerOrderNo,
      user: { id: joiner.id, displayName: joiner.displayName, email: joiner.email },
      contactEmail: joiner.email,
      paidAmount: 30,
      promoUsedAmount: 0,
      mode: 'join',
      groupBuyCode: gbCode,
      originUrl: 'https://accthub.test',
    });
    expect(retryWinner.refundedOnJoinConflict).toBe(false);
    expect(retryWinner.finalOrderStatus).toBe('grouping');

    // 4) 第三名真实买家参团 -> 3/3 正式满团发卡，随后对胜出买家执行后台退款，验证 group_buy_members.status 同步置为 refunded
    await ctx.db.insert(orders).values({
      orderNo: 'AH-W3-GB-THIRD',
      publicOrderNo: 'AHQ-W3-GB-THIRD',
      userId: third.id,
      contactEmail: third.email,
      productId: gbProd.id,
      productTitle: gbProd.title,
      specId: 'std',
      specName: '席位',
      quantity: 1,
      unitPrice: 30,
      totalAmount: 30,
      paymentMethod: 'balance',
      status: 'processing',
    });
    await postBalanceOrderDebit(ctx.db, {
      orderNo: 'AH-W3-GB-THIRD',
      userId: third.id,
      amount: 30,
      note: '第三人参团',
    });
    const completeRes = await commitPaidGroupBuyOrder(ctx.env, ctx.db, {
      siteAgentId: 0,
      product: gbProd,
      specId: 'std',
      orderNo: 'AH-W3-GB-THIRD',
      user: { id: third.id, displayName: third.displayName, email: third.email },
      contactEmail: third.email,
      paidAmount: 30,
      promoUsedAmount: 0,
      mode: 'join',
      groupBuyCode: gbCode,
      originUrl: 'https://accthub.test',
    });
    expect(completeRes.completed).toBe(true);
    expect(completeRes.finalOrderStatus).toBe('delivered');

    const refWinner = await ctx.jsonRequest(`/api/admin/orders/${winnerOrderNo}/refund`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(refWinner.status).toBe(200);
    const [winnerMemberAfterRef] = await ctx.db
      .select()
      .from(groupBuyMembers)
      .where(eq(groupBuyMembers.orderNo, winnerOrderNo));
    expect(winnerMemberAfterRef.status).toBe('refunded');

    await assertAllSevenFinanceChecksPass(ctx);
  });

  it('3. 秒杀名额、限量优惠券、未发货人工库存与 risk_review 风控待审单在退款时的全量原子回补闭环', async () => {
    ctx = createTestApp();
    const adminHeaders = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'w3-inv-grp', name: 'Wave3 库存组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'w3-inv-cat', name: 'Wave3 库存类', sortOrder: 1 })
      .returning();

    const pwd = await hashPassword('InvPass123!');
    const [buyer] = await ctx.db
      .insert(users)
      .values({
        siteAgentId: 0,
        email: 'w3-inv-buyer@example.test',
        displayName: 'InvBuyer',
        passwordHash: pwd,
        balance: 0,
      })
      .returning();
    await ctx.jsonRequest(`/api/admin/members/${buyer.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 500, reason: 'Wave3 库存回补测试初始注资' }),
    });

    const [coupon] = await ctx.db
      .insert(coupons)
      .values({
        ownerAgentId: 0,
        code: 'W3FLASH10',
        name: '秒杀限量券',
        discountType: 'fixed',
        discountValue: 10,
        maxUses: 1,
        usedCount: 1,
        isActive: 1,
      })
      .returning();

    // 场景 A：异步收银台限量秒杀单（flash_sale_limit=1, flash_sale_sold=1）因上游失败处于 fulfillment_failed -> 钱包补偿退款后回补秒杀名额与优惠券
    const [asyncFlashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w3-async-flash-fail',
        title: '异步秒杀失败回补商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 50,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    await ctx.db.insert(orders).values({
      orderNo: 'AH-W3-FLASH-ASYNC-FAIL',
      publicOrderNo: 'AHQ-W3-FLASH-ASYNC-FAIL',
      userId: buyer.id,
      contactEmail: buyer.email,
      productId: asyncFlashProd.id,
      productTitle: asyncFlashProd.title,
      specId: 'std',
      specName: '标准版',
      quantity: 1,
      unitPrice: 50,
      totalAmount: 40,
      couponCode: 'W3FLASH10',
      couponDiscount: 10,
      paymentMethod: 'epay',
      paymentIntentNo: 'PI-W3-FLASH-ASYNC-FAIL',
      status: 'fulfillment_failed',
    });
    await ctx.db.insert(paymentIntents).values({
      intentNo: 'PI-W3-FLASH-ASYNC-FAIL',
      bizType: 'order',
      bizRef: 'AH-W3-FLASH-ASYNC-FAIL',
      userId: buyer.id,
      provider: 'epay',
      amountCny: 40,
      payAmount: 40,
      providerTradeNo: 'EPAY-W3-FLASH-FAIL',
      status: 'paid',
      fulfillStatus: 'done',
      expiresAt: '2099-01-01 00:00:00',
      payloadJson: JSON.stringify({
        sandbox_simulated: false,
        fulfill_flash_sale_claimed: 1,
        fulfill_coupon_id: coupon.id,
      }),
    });

    const compRefund = await ctx.jsonRequest('/api/admin/orders/AH-W3-FLASH-ASYNC-FAIL/refund', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ route: 'wallet_compensation' }),
    });
    expect(compRefund.status).toBe(200);

    const [asyncProdAfter] = await ctx.db.select().from(products).where(eq(products.id, asyncFlashProd.id));
    expect(asyncProdAfter.flashSaleSold).toBe(0);
    const [couponAfter] = await ctx.db.select().from(coupons).where(eq(coupons.id, coupon.id));
    expect(couponAfter.usedCount).toBe(0);

    // 场景 B：即时余额支付人工代充秒杀商品（delivery_type='manual', stock_mode='manual', manual_stock=3, flash_sale_limit=1）
    // 下单后处于未发货 paid（manual_stock=2, flash_sale_sold=1）-> 退款后 manual_stock 回补至 3，flash_sale_sold 回补至 0
    const [manualFlashProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'w3-manual-flash',
        title: '人工代充秒杀回补商品',
        basePrice: 80,
        stockMode: 'manual',
        deliveryType: 'manual',
        manualStock: 3,
        flashSalePrice: 45,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '代充版', price: 80 }]),
        isActive: 1,
      })
      .returning();

    const loginRes = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: buyer.email, password: 'InvPass123!' }),
    });
    const buyerHeaders = { Authorization: `Bearer ${loginRes.data.token}` };

    const manualOrderRes = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>(
      '/api/orders',
      {
        method: 'POST',
        headers: buyerHeaders,
        body: JSON.stringify({
          product_id: manualFlashProd.id,
          spec_id: 'std',
          quantity: 1,
          contact_email: buyer.email,
          payment_method: 'balance',
        }),
      }
    );
    expect(manualOrderRes.status).toBe(200);
    expect(manualOrderRes.data.order.status).toBe('paid');
    const manualOrderNo = manualOrderRes.data.order.order_no;

    const [manualProdMid] = await ctx.db.select().from(products).where(eq(products.id, manualFlashProd.id));
    expect(manualProdMid.manualStock).toBe(2);
    expect(manualProdMid.flashSaleSold).toBe(1);
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleKey(manualOrderNo))).toBeTruthy();

    const refManual = await ctx.jsonRequest(`/api/admin/orders/${manualOrderNo}/refund`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(refManual.status).toBe(200);

    const [manualProdAfterRef] = await ctx.db
      .select()
      .from(products)
      .where(eq(products.id, manualFlashProd.id));
    expect(manualProdAfterRef.manualStock).toBe(3);
    expect(manualProdAfterRef.flashSaleSold).toBe(0);
    expect(await readWalletEvent(ctx.db, balanceOrderFlashSaleKey(manualOrderNo))).toBeUndefined();

    // 场景 C：开启 hold_delivery 风控使下一笔秒杀单进入 risk_review，管理员直接调用标准退款拒单 -> 余额退回且风控秒杀标记清除
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: 'Wave3 风控拒单退款验证' }),
    });
    const heldRes = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: manualFlashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: buyer.email,
        payment_method: 'balance',
      }),
    });
    expect(heldRes.status).toBe(200);
    expect(heldRes.data.order.status).toBe('risk_review');
    const riskOrderNo = heldRes.data.order.order_no;
    expect(await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(riskOrderNo))).toBeTruthy();

    const refRisk = await ctx.jsonRequest(`/api/admin/orders/${riskOrderNo}/refund`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(refRisk.status).toBe(200);
    const [riskOrdAfter] = await ctx.db.select().from(orders).where(eq(orders.orderNo, riskOrderNo));
    expect(riskOrdAfter.status).toBe('refunded');
    const [riskMarkerAfter] = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderRiskFlashSaleKey(riskOrderNo)));
    expect(riskMarkerAfter).toBeUndefined();

    // 买家初始 500 + 补偿 40 - 人工单 45 + 退 45 - 风控单 45 + 退 45 = 540
    const [buyerFinal] = await ctx.db.select().from(users).where(eq(users.id, buyer.id));
    expect(buyerFinal.balance).toBe(540);
    expect(walletEventKey('order-refund', riskOrderNo)).toBeTruthy();

    await assertAllSevenFinanceChecksPass(ctx);
  });
});
