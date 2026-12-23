import fs from 'node:fs';
import path from 'node:path';
import { isTrackableClientIp, normalizeCanonicalEmailIdentity } from '@shared/domain/email-identity';
import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { preloadNamespace } from '../../src/i18n';
import {
  adminAuditLogs,
  affiliateLedgers,
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  orders,
  productCards,
  products,
  promoTransactions,
  refundCommissionRecoveries,
  userLoginLogs,
  users,
} from '../../worker/db/schema/index';
import {
  ensureUserReferralCode,
  recoverPendingAffiliateRewards,
  updateSiteAffiliateConfig,
} from '../../worker/domains/account/affiliate.service';
import { approveRiskOrder } from '../../worker/domains/admin/admin.orders-cards.service';
import {
  getAgentLineageNodeRepo,
  loadAgentLineageChainRepo,
} from '../../worker/domains/agent/settlement.repo';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { processOrderRefund } from '../../worker/domains/refund/refund.service';
import { resetResellerNonceCacheForTest } from '../../worker/domains/reseller/reseller.service';
import { parseAndNormalizeIpBlacklistPattern } from '../../worker/domains/risk/risk.repo';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 16：分销推广返佣防自买刷佣、多级结算单调钳位冲正、风控规则引擎加固与前端 i18n 分片去重集成验证', () => {
  let ctx: TestAppContext;
  let adminAuth: { Authorization: string };
  let catId: number;
  let mainProductId: number;
  let tierL1Id: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    resetResellerNonceCacheForTest();
    ctx = createTestApp();
    adminAuth = await ctx.adminHeaders();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'wave16-grp', name: 'Wave16 分组', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'wave16-cat', name: 'Wave16 分类', sortOrder: 1 })
      .returning();
    catId = cat.id;

    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        ownerAgentId: 0,
        slug: 'wave16-pro',
        title: 'Wave16 旗舰独享会员',
        basePrice: 100,
        costPrice: 40,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'default', name: '月卡', price: 100 }]),
        isActive: 1,
      })
      .returning();
    mainProductId = prod.id;

    await ctx.db.insert(productCards).values(
      Array.from({ length: 12 }, (_, idx) => ({
        productId: prod.id,
        specId: 'default',
        cardContent: `W16-CARD-${String(idx + 1).padStart(3, '0')}`,
        status: 'available',
      }))
    );

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w16_l1',
        name: 'Wave16 总代',
        levelRank: 1,
        minRecharge: 100,
        discountRate: 0.85,
      })
      .returning();
    tierL1Id = tier.id;
  });

  afterEach(() => {
    ctx.close();
  });

  async function registerAndTopup(
    email: string,
    opts?: { referralCode?: string; clientIp?: string; topup?: number; origin?: string }
  ) {
    const origin = opts?.origin ?? 'http://localhost';
    const headers: Record<string, string> = {};
    if (opts?.clientIp) headers['CF-Connecting-IP'] = opts.clientIp;
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number; email: string } }>(
      `${origin}/api/auth/register`,
      {
        method: 'POST',
        headers,
        body: JSON.stringify({
          email,
          password: 'Password123!',
          referral_code: opts?.referralCode,
        }),
      }
    );
    expect(reg.status, JSON.stringify(reg.data)).toBe(200);
    const token = reg.data.token;
    const userId = reg.data.user.id;
    if (opts?.topup && opts.topup > 0) {
      const top = await ctx.jsonRequest(`${origin}/api/account/recharge`, {
        method: 'POST',
        headers: { ...headers, Authorization: `Bearer ${token}` },
        body: JSON.stringify({ amount: opts.topup, payment_method: 'alipay' }),
      });
      expect(top.status).toBe(200);
    }
    return { token, userId };
  }

  it('1. Affiliate 归因防自买刷佣：拦截 +tag/Gmail 点号别名与同真实 IP 自邀自买、拉黑冻结、直收零铸币、分站毛利硬封顶及风控放行补结', async () => {
    // 邮箱身份归一化与可追踪公网 IP 边界
    expect(normalizeCanonicalEmailIdentity('A.l.i.c.e+sock1@GoogleMail.com')).toBe('alice@gmail.com');
    expect(normalizeCanonicalEmailIdentity('Bob+promo99@Example.org')).toBe('bob@example.org');
    expect(isTrackableClientIp('127.0.0.1')).toBe(false);
    expect(isTrackableClientIp('::1')).toBe(false);
    expect(isTrackableClientIp('203.0.113.50')).toBe(true);

    await updateSiteAffiliateConfig(ctx.env, 0, {
      enabled: true,
      commission_rate: 0.2,
      min_order_amount: 10,
      max_reward: 50,
    });

    const referrer = await registerAndTopup('alice.ref@gmail.com', { clientIp: '203.0.113.50' });
    const refCode = await ensureUserReferralCode(ctx.db, referrer.userId);
    await ctx.db.insert(userLoginLogs).values({
      userId: referrer.userId,
      ip: '203.0.113.50',
      userAgent: 'Vitest/Wave16',
    });

    // Gmail 点号 + 子地址马甲自注册归因被静默剥离
    const aliasSock = await registerAndTopup('a.l.i.c.e.ref+puppet@googlemail.com', {
      referralCode: refCode,
      clientIp: '198.51.100.11',
    });
    const [aliasRow] = await ctx.db.select().from(users).where(eq(users.id, aliasSock.userId));
    expect(aliasRow.referredByUserId).toBeNull();

    // 同真实公网 IP 注册马甲归因被剥离
    const sameIpSock = await registerAndTopup('distinct-sock@example.com', {
      referralCode: refCode,
      clientIp: '203.0.113.50',
    });
    const [sameIpRow] = await ctx.db.select().from(users).where(eq(users.id, sameIpSock.userId));
    expect(sameIpRow.referredByUserId).toBeNull();

    // 独立邮箱 + 独立真实公网 IP 正常绑定推荐关系
    const realBuyer = await registerAndTopup('legit-friend@example.com', {
      referralCode: refCode,
      clientIp: '198.51.100.88',
      topup: 600,
    });
    const [buyerRow] = await ctx.db.select().from(users).where(eq(users.id, realBuyer.userId));
    expect(buyerRow.referredByUserId).toBe(referrer.userId);

    // 下单阶段防自买：被推荐人填推荐人 +tag 收货邮箱或复用推荐人真实 IP 均不派佣
    const selfEmailOrder = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>(
      '/api/orders',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${realBuyer.token}`,
          'CF-Connecting-IP': '198.51.100.88',
        },
        body: JSON.stringify({
          product_id: mainProductId,
          spec_id: 'default',
          quantity: 1,
          contact_email: 'alice.ref+kickback@gmail.com',
          payment_method: 'balance',
        }),
      }
    );
    expect(selfEmailOrder.status).toBe(200);
    expect(
      await ctx.db
        .select()
        .from(affiliateLedgers)
        .where(eq(affiliateLedgers.orderNo, selfEmailOrder.data.order.order_no))
    ).toHaveLength(0);

    const selfIpOrder = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>(
      '/api/orders',
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${realBuyer.token}`,
          'CF-Connecting-IP': '203.0.113.50',
        },
        body: JSON.stringify({
          product_id: mainProductId,
          spec_id: 'default',
          quantity: 1,
          contact_email: 'legit-friend@example.com',
          payment_method: 'balance',
        }),
      }
    );
    expect(selfIpOrder.status).toBe(200);
    expect(
      await ctx.db
        .select()
        .from(affiliateLedgers)
        .where(eq(affiliateLedgers.orderNo, selfIpOrder.data.order.order_no))
    ).toHaveLength(0);

    // 开启 hold_delivery 紧急挂起后下单进入 risk_review，管理员 risk-approve 放行须自动补建并结算推广金
    const holdSwitch = await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: 'Wave16 风控挂起演练' }),
    });
    expect(holdSwitch.status).toBe(200);
    const heldOrder = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${realBuyer.token}`,
        'CF-Connecting-IP': '198.51.100.88',
      },
      body: JSON.stringify({
        product_id: mainProductId,
        spec_id: 'default',
        quantity: 1,
        contact_email: 'legit-friend@example.com',
        payment_method: 'balance',
      }),
    });
    expect(heldOrder.data.order.status).toBe('risk_review');

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '恢复正常' }),
    });
    const approved = await approveRiskOrder(
      ctx.env,
      { actorUserId: 0, actorEmail: 'admin@accthub.local', actorRole: 'super_admin', ip: '198.51.100.1' },
      heldOrder.data.order.order_no,
      'http://localhost'
    );
    expect(approved.status).toBe('delivered');

    const [heldAffLedger] = await ctx.db
      .select()
      .from(affiliateLedgers)
      .where(eq(affiliateLedgers.orderNo, heldOrder.data.order.order_no));
    expect(heldAffLedger).toMatchObject({
      referrerUserId: referrer.userId,
      rewardAmount: 20,
      status: 'settled',
    });

    // 分站毛利封顶 & 拉黑推荐人冻结：站长拿货底价 85，售价 90（毛利仅 5 元），20% 返佣（18 元）封顶为 5 元
    const subOwner = await registerAndTopup('sub-owner-w16@example.com', { topup: 300 });
    const openSub = await ctx.jsonRequest<{ agent: { id: number; slug: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${subOwner.token}` },
      body: JSON.stringify({ target_tier_id: tierL1Id, payment_method: 'balance' }),
    });
    expect(openSub.status).toBe(200);
    const subId = openSub.data.agent.id;
    const subOrigin = `http://${openSub.data.agent.slug}.localhost`;
    await ctx.db.update(agents).set({ markupPercent: -10 }).where(eq(agents.id, subId));
    // 将分站定制价设为 90 元（底价 85，毛利 5 元）
    await ctx.jsonRequest('/api/agent/product-prices', {
      method: 'PUT',
      headers: { Authorization: `Bearer ${subOwner.token}` },
      body: JSON.stringify({
        items: [{ product_id: mainProductId, spec_id: 'default', custom_price: 90 }],
      }),
    });
    await updateSiteAffiliateConfig(ctx.env, subId, {
      enabled: true,
      commission_rate: 0.2,
      min_order_amount: 10,
      max_reward: 50,
    });

    const subRef = await registerAndTopup('sub-ref@example.com', {
      origin: subOrigin,
      clientIp: '198.51.100.61',
    });
    const subRefCode = await ensureUserReferralCode(ctx.db, subRef.userId);
    const subBuyer = await registerAndTopup('sub-buyer@example.com', {
      origin: subOrigin,
      referralCode: subRefCode,
      clientIp: '198.51.100.62',
      topup: 300,
    });
    const subOrd = await ctx.jsonRequest<{ order: { order_no: string; total_amount: number } }>(
      `${subOrigin}/api/orders`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${subBuyer.token}`,
          'CF-Connecting-IP': '198.51.100.62',
        },
        body: JSON.stringify({
          product_id: mainProductId,
          spec_id: 'default',
          quantity: 1,
          contact_email: 'sub-buyer@example.com',
          payment_method: 'balance',
        }),
      }
    );
    expect(subOrd.status).toBe(200);
    expect(subOrd.data.order.total_amount).toBe(90);
    const [subAff] = await ctx.db
      .select()
      .from(affiliateLedgers)
      .where(eq(affiliateLedgers.orderNo, subOrd.data.order.order_no));
    expect(subAff.rewardAmount).toBe(5);
    expect(subAff.status).toBe('settled');

    // 拉黑分站推荐人后，复购不再产生推广返佣
    await ctx.db.update(users).set({ status: 'blacklisted' }).where(eq(users.id, subRef.userId));
    const afterBanOrd = await ctx.jsonRequest<{ order: { order_no: string } }>(`${subOrigin}/api/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${subBuyer.token}`,
        'CF-Connecting-IP': '198.51.100.62',
      },
      body: JSON.stringify({
        product_id: mainProductId,
        spec_id: 'default',
        quantity: 1,
        contact_email: 'sub-buyer@example.com',
        payment_method: 'balance',
      }),
    });
    expect(afterBanOrd.status).toBe(200);
    expect(
      await ctx.db
        .select()
        .from(affiliateLedgers)
        .where(eq(affiliateLedgers.orderNo, afterBanOrd.data.order.order_no))
    ).toHaveLength(0);
  });

  it('2. 多级结算单调钳位与退款冲正：3跳隔代折率倒挂钳位、Affiliate 待结/部分消费追回、多级应收抵扣、直收退款保营收与 7 项对账全绿', async () => {
    // 3 跳代理链隔代倒挂：L1=0.85 -> L2=0.70(配置失误低于 L1) -> L3=0.75，单调下推后均钳位至 0.85
    const [t1, t2Inverted, t3Inverted] = await ctx.db
      .insert(agentTiers)
      .values([
        { ownerAgentId: 0, code: 'm_l1', name: 'L1', levelRank: 3, discountRate: 0.85 },
        { ownerAgentId: 0, code: 'm_l2_inv', name: 'L2Inv', levelRank: 2, discountRate: 0.7 },
        { ownerAgentId: 0, code: 'm_l3_inv', name: 'L3Inv', levelRank: 1, discountRate: 0.75 },
      ])
      .returning();
    const u1 = await registerAndTopup('l1-mono@example.com');
    const u2 = await registerAndTopup('l2-mono@example.com');
    const u3 = await registerAndTopup('l3-mono@example.com');
    const [a1] = await ctx.db
      .insert(agents)
      .values({
        userId: u1.userId,
        tierId: t1.id,
        slug: 'mono-l1',
        brandName: 'MonoL1',
        ancestorPath: '/',
        apiKey: 'k-mono-1',
      })
      .returning();
    const [a2] = await ctx.db
      .insert(agents)
      .values({
        userId: u2.userId,
        tierId: t2Inverted.id,
        parentAgentId: a1.id,
        ancestorPath: `/${a1.id}/`,
        slug: 'mono-l2',
        brandName: 'MonoL2',
        apiKey: 'k-mono-2',
      })
      .returning();
    const [a3] = await ctx.db
      .insert(agents)
      .values({
        userId: u3.userId,
        tierId: t3Inverted.id,
        parentAgentId: a2.id,
        ancestorPath: `/${a1.id}/${a2.id}/`,
        slug: 'mono-l3',
        brandName: 'MonoL3',
        apiKey: 'k-mono-3',
      })
      .returning();

    const chain = await loadAgentLineageChainRepo(ctx.db, a3.id);
    expect(chain?.seller.discount_rate).toBe(0.85);
    expect(chain?.ancestors.map((n) => n.discount_rate)).toEqual([0.85, 0.85]);
    const singleNodeL3 = await getAgentLineageNodeRepo(ctx.db, a3.id);
    expect(singleNodeL3?.discount_rate).toBe(0.85);

    // 正常 3 跳梯度 L1(0.70) -> L2(0.80) -> L3(0.90) + Affiliate 已结算部分花掉 + 退款冲正与应收抵扣
    const [g1, g2, g3] = await ctx.db
      .insert(agentTiers)
      .values([
        { ownerAgentId: 0, code: 'g_l1', name: 'GL1', levelRank: 3, discountRate: 0.7 },
        { ownerAgentId: 0, code: 'g_l2', name: 'GL2', levelRank: 2, discountRate: 0.8 },
        { ownerAgentId: 0, code: 'g_l3', name: 'GL3', levelRank: 1, discountRate: 0.9 },
      ])
      .returning();
    await ctx.db.update(agents).set({ tierId: g1.id }).where(eq(agents.id, a1.id));
    await ctx.db.update(agents).set({ tierId: g2.id }).where(eq(agents.id, a2.id));
    await ctx.db.update(agents).set({ tierId: g3.id, markupPercent: 0 }).where(eq(agents.id, a3.id));

    await updateSiteAffiliateConfig(ctx.env, a3.id, {
      enabled: true,
      commission_rate: 0.08,
      min_order_amount: 10,
      max_reward: 50,
    });
    const l3Origin = 'http://mono-l3.localhost';
    const affReferrer = await registerAndTopup('l3-referrer@example.com', {
      origin: l3Origin,
      clientIp: '198.51.100.91',
      topup: 100,
    });
    const l3RefCode = await ensureUserReferralCode(ctx.db, affReferrer.userId);
    const l3Buyer = await registerAndTopup('l3-buyer@example.com', {
      origin: l3Origin,
      referralCode: l3RefCode,
      clientIp: '198.51.100.92',
      topup: 300,
    });

    const sale = await ctx.jsonRequest<{ order: { order_no: string } }>(`${l3Origin}/api/orders`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${l3Buyer.token}`,
        'CF-Connecting-IP': '198.51.100.92',
      },
      body: JSON.stringify({
        product_id: mainProductId,
        spec_id: 'default',
        quantity: 1,
        contact_email: 'l3-buyer@example.com',
        payment_method: 'balance',
      }),
    });
    expect(sale.status).toBe(200);
    const saleOrderNo = sale.data.order.order_no;

    // L3 零售利润 100 - 90 = 10，Affiliate 8% = 8 元 <= 10 元毛利上限 -> 全额发放 8 元
    const [affBefore] = await ctx.db
      .select()
      .from(affiliateLedgers)
      .where(eq(affiliateLedgers.orderNo, saleOrderNo));
    expect(affBefore).toMatchObject({ rewardAmount: 8, status: 'settled' });
    const comms = await ctx.db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, saleOrderNo));
    expect(comms).toHaveLength(3); // 3 条分润：L3 direct_sale 10 + L2 override 10 + L1 override 10

    // 推荐人先花掉 5 元推广消费金（剩余 3 元 promo_balance），之后原单发生退款
    const spendOrd = await ctx.jsonRequest<{ order: { order_no: string; promo_used_amount: number } }>(
      `${l3Origin}/api/orders`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${affReferrer.token}`,
          'CF-Connecting-IP': '198.51.100.91',
        },
        body: JSON.stringify({
          product_id: mainProductId,
          spec_id: 'default',
          quantity: 1,
          contact_email: 'l3-referrer@example.com',
          payment_method: 'balance',
          use_promo_balance: true,
        }),
      }
    );
    expect(spendOrd.status).toBe(200);
    expect(spendOrd.data.order.promo_used_amount).toBe(8);

    // L2 代理通过真实主站购买消费掉 12 元（两笔分润共 10+10=20 元 -> 剩余 8 元 < 待冲正 10 元 -> 产生 2 元应收欠款），全程保持真实双式账本守恒
    const [smallProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: 0,
        slug: 'wave16-small-item',
        title: '小额测试品',
        basePrice: 22,
        costPrice: 5,
        stockMode: 'manual_stock',
        manualStock: 20,
        deliveryType: 'manual',
        specsJson: JSON.stringify([{ id: 'default', name: '标准', price: 22 }]),
        isActive: 1,
      })
      .returning();
    const u2Spend = await ctx.jsonRequest<{ order: { status: string } }>('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${u2.token}`, 'CF-Connecting-IP': '198.51.100.99' },
      body: JSON.stringify({
        product_id: smallProd.id,
        spec_id: 'default',
        quantity: 3,
        contact_email: 'l2-mono@example.com',
        payment_method: 'balance',
      }),
    });
    expect(u2Spend.status, JSON.stringify(u2Spend.data)).toBe(200);
    const [u2BeforeRefund] = await ctx.db.select().from(users).where(eq(users.id, u2.userId));
    expect(u2BeforeRefund.balance).toBeLessThan(10);

    const refundRes = await processOrderRefund(ctx.env, saleOrderNo, { action: 'request', route: 'wallet' });
    expect(refundRes.refund?.status).toBe('succeeded');

    const [affAfter] = await ctx.db
      .select()
      .from(affiliateLedgers)
      .where(eq(affiliateLedgers.orderNo, saleOrderNo));
    expect(affAfter).toMatchObject({ status: 'clawed_back', clawedBackAmount: 0 });

    const recoveries = await ctx.db
      .select()
      .from(refundCommissionRecoveries)
      .where(eq(refundCommissionRecoveries.orderNo, saleOrderNo));
    const l2Rec = recoveries.find((r) => r.beneficiaryAgentId === a2.id);
    expect(l2Rec).toMatchObject({
      assessedAmount: 10,
      recoveredAmount: u2BeforeRefund.balance,
      receivableAmount: Number((10 - u2BeforeRefund.balance).toFixed(2)),
    });
    expect(l2Rec?.receivableAmount).toBeGreaterThan(0);
    const [a3After] = await ctx.db.select().from(agents).where(eq(agents.id, a3.id));
    expect(a3After.totalRevenue).toBe(92); // 第 1 单 100 元 + 第 2 单抵扣 8 元推广金后实付 92 元 = 192 元，退第 1 单精确回退至 92 元

    // 待结（pending）Affiliate 记录在退款时须原子置为 clawed_back(0)，后续 Cron recover 不会补发
    const mainBuyer = await registerAndTopup('main-pend-buyer@example.com', {
      clientIp: '198.51.100.96',
      topup: 100,
    });
    const realPendPurchase = await ctx.jsonRequest<{ order: { order_no: string } }>('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${mainBuyer.token}`,
        'CF-Connecting-IP': '198.51.100.96',
      },
      body: JSON.stringify({
        product_id: smallProd.id,
        spec_id: 'default',
        quantity: 1,
        contact_email: 'main-pend-buyer@example.com',
        payment_method: 'balance',
      }),
    });
    expect(realPendPurchase.status).toBe(200);
    const pendingOrderNo = realPendPurchase.data.order.order_no;
    await ctx.db.insert(affiliateLedgers).values({
      orderNo: pendingOrderNo,
      referrerUserId: affReferrer.userId,
      buyerUserId: mainBuyer.userId,
      orderAmount: 22,
      commissionRate: 0.1,
      rewardAmount: 2.2,
      status: 'pending',
    });
    await processOrderRefund(ctx.env, pendingOrderNo, { action: 'request', route: 'wallet' });
    const recoveredCount = await recoverPendingAffiliateRewards(ctx.env);
    expect(recoveredCount).toBe(0);
    const [pendAffAfter] = await ctx.db
      .select()
      .from(affiliateLedgers)
      .where(eq(affiliateLedgers.orderNo, pendingOrderNo));
    expect(pendAffAfter).toMatchObject({ status: 'clawed_back', clawedBackAmount: 0 });

    // 全程真实双式记账：核验全部 7 项财务守恒检查均通过
    const promoTxRows = await ctx.db.select().from(promoTransactions);
    expect(promoTxRows.length).toBeGreaterThan(0);
    const recon = await getFinanceReconciliation(ctx.env, '30');
    expect(recon.integrity_checks.filter((c) => !c.passed)).toEqual([]);
  });

  it('3. 风控规则引擎加固：CIDR 规范化与防自锁死、不可变审计留痕、同邮箱主体挂起单联防、Reseller B2B 硬闸与套餐子品成本保护', async () => {
    // CIDR 解析规范化与危险掩码/回环拦截
    expect(parseAndNormalizeIpBlacklistPattern('203.0.113.42/24')).toEqual({
      ok: true,
      normalized: '203.0.113.0/24',
    });
    expect(parseAndNormalizeIpBlacklistPattern('0.0.0.0/0').ok).toBe(false);
    expect(parseAndNormalizeIpBlacklistPattern('10.0.0.0/4').ok).toBe(false);
    expect(parseAndNormalizeIpBlacklistPattern('2001:db8::/8').ok).toBe(false);
    expect(parseAndNormalizeIpBlacklistPattern('127.0.0.1').ok).toBe(false);
    expect(parseAndNormalizeIpBlacklistPattern('999.999.999.1').ok).toBe(false);

    // 拦截管理员把自身当前访问 IP 拉入黑名单自锁
    const selfBan = await ctx.jsonRequest('/api/admin/risk/ip-blacklist', {
      method: 'POST',
      headers: { ...adminAuth, 'CF-Connecting-IP': '198.51.100.77' },
      body: JSON.stringify({ ip_pattern: '198.51.100.0/24', reason: '误封自身网段' }),
    });
    expect(selfBan.status).toBe(400);

    // 正常封禁攻击网段 203.0.113.42/24 -> 自动规范化为 203.0.113.0/24 并写入审计日志
    const banOk = await ctx.jsonRequest<{ item: { id: number; ip_pattern: string } }>(
      '/api/admin/risk/ip-blacklist',
      {
        method: 'POST',
        headers: { ...adminAuth, 'CF-Connecting-IP': '198.51.100.77' },
        body: JSON.stringify({ ip_pattern: '203.0.113.42/24', reason: '撞库扫描网段' }),
      }
    );
    expect(banOk.status).toBe(201);
    expect(banOk.data.item.ip_pattern).toBe('203.0.113.0/24');

    // 黑名单 IP 在注册、OAuth 授权入口与 B2B Reseller API 均被拦截
    const blockedReg = await ctx.jsonRequest('/api/auth/register', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.199' },
      body: JSON.stringify({ email: 'attacker@example.com', password: 'Password123!' }),
    });
    expect(blockedReg.status).toBe(403);

    const blockedOauth = await ctx.jsonRequest('/api/auth/oauth/start', {
      method: 'POST',
      headers: { 'CF-Connecting-IP': '203.0.113.200' },
      body: JSON.stringify({ provider: 'github' }),
    });
    expect(blockedOauth.status).toBe(403);

    const resellerOwner = await registerAndTopup('b2b-risk@example.com', { topup: 400 });
    const openB2b = await ctx.jsonRequest<{ agent: { api_key: string } }>('/api/agent/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${resellerOwner.token}` },
      body: JSON.stringify({ target_tier_id: tierL1Id, payment_method: 'balance' }),
    });
    const b2bKey = openB2b.data.agent.api_key;

    const blockedResellerIp = await ctx.jsonRequest('/api/v1/reseller/products', {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${b2bKey}`,
        'CF-Connecting-IP': '203.0.113.8',
      },
    });
    expect(blockedResellerIp.status).toBe(403);

    // 紧急维护/暂停发卡模式下，B2B Reseller /order 同样受硬闸保护
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '上游异常熔断' }),
    });
    const blockedB2bHold = await ctx.jsonRequest('/api/v1/reseller/order', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${b2bKey}`,
        'CF-Connecting-IP': '198.51.100.55',
      },
      body: JSON.stringify({
        product_id: mainProductId,
        spec_id: 'default',
        quantity: 1,
        out_trade_no: 'B2B-HOLD-001',
      }),
    });
    expect(blockedB2bHold.status).toBe(503);
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminAuth,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '解除熔断' }),
    });

    // 校验 max_cards_1h < max_cards_5m 非法倒挂拦截 + 同邮箱主体 (+tag/点号) 轮换 IP 未付挂起单联防
    const badCfg = await ctx.jsonRequest('/api/admin/risk/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        emergency_mode: 'normal',
        alert_emails: '',
        max_pending_per_ip: 2,
        pending_window_minutes: 10,
        max_cards_5m: 50,
        max_cards_1h: 20,
        max_upstream_daily_spend: 5000,
        min_cost_guard_enabled: true,
      }),
    });
    expect(badCfg.status).toBe(400);

    const goodCfg = await ctx.jsonRequest('/api/admin/risk/config', {
      method: 'PUT',
      headers: adminAuth,
      body: JSON.stringify({
        emergency_mode: 'normal',
        alert_emails: '',
        max_pending_orders_per_ip_10m: 2,
        max_pending_orders_per_email_10m: 2,
        max_cards_5m: 30,
        max_cards_1h: 120,
        max_upstream_daily_spend: 5000,
        min_cost_guard_enabled: true,
      }),
    });
    expect(goodCfg.status).toBe(200);

    await ctx.db.insert(orders).values([
      {
        orderNo: 'AHW16FLOOD1',
        contactEmail: 'f.l.o.o.d+1@gmail.com',
        buyerIp: '198.51.100.101',
        productId: mainProductId,
        productTitle: 'Flood1',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        paymentMethod: 'alipay_f2f',
        status: 'pending_payment',
      },
      {
        orderNo: 'AHW16FLOOD2',
        contactEmail: 'flood+2@googlemail.com',
        buyerIp: '198.51.100.102',
        productId: mainProductId,
        productTitle: 'Flood2',
        quantity: 1,
        unitPrice: 100,
        totalAmount: 100,
        paymentMethod: 'alipay_f2f',
        status: 'pending_payment',
      },
    ]);
    const floodUser = await registerAndTopup('flood-runner@example.com', {
      clientIp: '198.51.100.103',
      topup: 200,
    });
    const thirdFlood = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${floodUser.token}`,
        'CF-Connecting-IP': '198.51.100.103',
      },
      body: JSON.stringify({
        product_id: mainProductId,
        spec_id: 'default',
        quantity: 1,
        contact_email: 'flood+3@gmail.com',
        payment_method: 'balance',
      }),
    });
    expect(thirdFlood.status).toBe(429);

    // 套餐捆绑商品未填主品 costPrice 但子品总成本 80 元、套餐错配标价 20 元（< 80 * 0.6 = 48）时触发防击穿硬拦截
    const [bundleProd] = await ctx.db
      .insert(products)
      .values({
        categoryId: catId,
        ownerAgentId: 0,
        slug: 'wave16-underpriced-bundle',
        title: '错配低价套餐',
        basePrice: 20,
        costPrice: 0,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'default', name: '套餐', price: 20 }]),
        bundleItemsJson: JSON.stringify([{ product_id: mainProductId, spec_id: 'default', quantity: 2 }]),
        isActive: 1,
      })
      .returning();
    const bundleBuyer = await registerAndTopup('bundle-guard@example.com', {
      clientIp: '198.51.100.150',
      topup: 200,
    });
    const belowCostRes = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bundleBuyer.token}`,
        'CF-Connecting-IP': '198.51.100.150',
      },
      body: JSON.stringify({
        product_id: bundleProd.id,
        spec_id: 'default',
        quantity: 1,
        contact_email: 'bundle-guard@example.com',
        payment_method: 'balance',
      }),
    });
    expect(belowCostRes.status).toBe(403);

    // 核验风控变更不可变审计日志完整落盘
    const audits = await ctx.db.select().from(adminAuditLogs);
    const actions = new Set(audits.map((a) => a.action));
    expect(actions.has('risk.ip_blacklist_add')).toBe(true);
    expect(actions.has('risk.emergency_switch')).toBe(true);
    expect(actions.has('risk.config_update')).toBe(true);
  });

  it('4. 前端 i18n 并发去重与构建分片守卫：48 并发 preloadNamespace 单 Promise 去重、20 个业务域语种分片与重型页面瘦身达标', async () => {
    const defaultDict = { hello: '你好', checkout: '立即结账' };
    let enLoaderInvocations = 0;
    const loaders = {
      'zh-TW': async () => ({ hello: '你好', checkout: '立即結帳' }),
      en: async () => {
        enLoaderInvocations += 1;
        await new Promise((r) => setTimeout(r, 15));
        return { hello: 'Hello', checkout: 'Checkout Now' };
      },
      ja: async () => ({ hello: 'こんにちは', checkout: '今すぐ購入' }),
      ko: async () => ({ hello: '안녕하세요', checkout: '지금 결제' }),
    };

    // 模拟 48 张商品卡片在英文语种下同帧并发请求同一命名空间字典
    const results = await Promise.all(
      Array.from({ length: 48 }, () => preloadNamespace(defaultDict, loaders, 'en'))
    );
    expect(enLoaderInvocations).toBe(1);
    expect(results[0]).toEqual({ hello: 'Hello', checkout: 'Checkout Now' });
    expect(new Set(results).size).toBe(1);

    // 校验生产构建产物（若 dist/client/assets 已生成则验证分片数量与关键包体积上限）
    const assetsDir = path.resolve(process.cwd(), 'dist/client/assets');
    if (fs.existsSync(assetsDir)) {
      const jsFiles = fs.readdirSync(assetsDir).filter((f) => f.endsWith('.js'));
      const sizeOf = (prefix: string) => {
        const hit = jsFiles.find((f) => f.startsWith(prefix));
        return hit ? fs.statSync(path.join(assetsDir, hit)).size : -1;
      };
      expect(jsFiles.filter((f) => f.startsWith('vendor-zod-'))).toHaveLength(0);
      const i18nShards = jsFiles.filter((f) => f.startsWith('i18n-'));
      expect(i18nShards).toHaveLength(36);
      for (const shard of i18nShards) {
        expect(fs.statSync(path.join(assetsDir, shard)).size, `${shard} exceeds 38kB cap`).toBeLessThan(
          38_500
        );
      }
      expect(jsFiles.length).toBeLessThanOrEqual(248);
      expect(sizeOf('index-')).toBeGreaterThan(0);
      expect(sizeOf('index-')).toBeLessThan(151_500);
      expect(sizeOf('AgentPortalPage-')).toBeLessThan(25_000);
      expect(sizeOf('ApiDocsPage-')).toBeLessThan(21_500);
      expect(sizeOf('TwoFactorPage-')).toBeLessThan(27_000);
      expect(sizeOf('AdminOrdersTab-')).toBeLessThan(15_000);
    }
  });
});
