import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  agentTiers,
  agentWithdrawals,
  categories,
  categoryGroups,
  productCards,
  products,
  rechargeCdks,
  refundCommissionRecoveries,
  siteSettings,
  users,
} from '../../worker/db/schema/index';
import { getFinanceReconciliation } from '../../worker/domains/finance/finance.service';
import { createPaymentIntent } from '../../worker/domains/payment/payment.service';
import {
  computeResellerHmacHex,
  resetResellerNonceCacheForTest,
} from '../../worker/domains/reseller/reseller.service';
import { normalizeClientIpLiteral, resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('Wave 11：Reseller OpenAPI 签名鉴权/限流与钱包提现/充值子账本对账对抗测试', () => {
  let ctx: TestAppContext;
  let productId: number;
  let tierId: number;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    resetResellerNonceCacheForTest();
    ctx = createTestApp();

    const [grp] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'ai-w11', name: 'AI Wave11', sortOrder: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: grp.id, slug: 'gpt-w11', name: 'GPT Wave11', sortOrder: 1 })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        categoryId: cat.id,
        slug: 'gpt-team-w11',
        title: 'GPT Team 席位',
        basePrice: 100,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'month', name: '月卡', price: 100 }]),
        isActive: 1,
      })
      .returning();
    productId = prod.id;

    await ctx.db.insert(productCards).values([
      { productId: prod.id, specId: 'month', cardContent: 'W11-CARD-001', status: 'available' },
      { productId: prod.id, specId: 'month', cardContent: 'W11-CARD-002', status: 'available' },
    ]);

    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({
        ownerAgentId: 0,
        code: 'w11_l1',
        name: 'Wave11 总代',
        levelRank: 2,
        minRecharge: 200,
        discountRate: 0.7,
      })
      .returning();
    tierId = tier.id;
  });

  afterEach(() => {
    ctx.close();
  });

  async function setupResellerAgent(email: string, initialBalance = 500) {
    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email, password: 'Password123!' }),
    });
    const userId = reg.data.user.id;
    // 通过沙盒直充建立守恒余额与流水
    const topup = await ctx.jsonRequest<{ balance: number }>('/api/account/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ amount: initialBalance, payment_method: 'alipay' }),
    });
    expect(topup.status).toBe(200);

    const open = await ctx.jsonRequest<{
      agent: { id: number; slug: string; api_key: string };
    }>('/api/agent/recharge', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg.data.token}` },
      body: JSON.stringify({ target_tier_id: tierId, payment_method: 'balance' }),
    });
    expect(open.status).toBe(200);
    return {
      token: reg.data.token,
      userId,
      agentId: open.data.agent.id,
      slug: open.data.agent.slug,
      apiKey: open.data.agent.api_key,
    };
  }

  it('1. Reseller OpenAPI 零明文密钥 HMAC-SHA256 签名鉴权、防篡改、Nonce 防重放、32KB 体积守卫与小写 bearer 兼容', async () => {
    const reseller = await setupResellerAgent('reseller-hmac@example.com', 500);
    const nowSec = String(Math.floor(Date.now() / 1000));

    // (a) RFC 9110 小写 bearer 头正常鉴权
    const lowerBearer = await ctx.jsonRequest<{ agent_slug: string }>('/api/v1/reseller/balance', {
      headers: { Authorization: `bearer ${reseller.apiKey}` },
    });
    expect(lowerBearer.status).toBe(200);
    expect(lowerBearer.data.agent_slug).toBe(reseller.slug);

    // (b) 零明文密钥传输：仅凭 X-Reseller-Agent + Timestamp + Nonce + HMAC Signature 下单
    const orderBody = JSON.stringify({
      product_id: productId,
      spec_id: 'month',
      quantity: 1,
      idempotency_key: 'w11-hmac-order-1',
    });
    const nonce1 = 'nonce_wave11_order_0001';
    const sig1 = await computeResellerHmacHex({
      apiKey: reseller.apiKey,
      timestamp: nowSec,
      nonce: nonce1,
      method: 'POST',
      pathWithQuery: '/api/v1/reseller/order',
      rawBody: orderBody,
    });

    // 篡改请求体（quantity: 2）但沿用原签名 -> 401 拦截
    const tamperedRes = await ctx.jsonRequest('/api/v1/reseller/order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Reseller-Agent': reseller.slug,
        'X-Reseller-Timestamp': nowSec,
        'X-Reseller-Nonce': 'nonce_wave11_tamper_0001',
        'X-Reseller-Signature': `sha256=${sig1}`,
      },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'month',
        quantity: 2,
        idempotency_key: 'w11-hmac-order-1',
      }),
    });
    expect(tamperedRes.status).toBe(401);

    // 合法签名请求正常出卡，且命中独立 reseller_order_write 限流策略
    const signedOrder = await ctx.jsonRequest<{ ok: boolean; status: string; cards: string[] }>(
      '/api/v1/reseller/order',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Reseller-Agent': reseller.slug,
          'X-Reseller-Timestamp': nowSec,
          'X-Reseller-Nonce': nonce1,
          'X-Reseller-Signature': `sha256=${sig1}`,
        },
        body: orderBody,
      }
    );
    expect(signedOrder.status).toBe(200);
    expect(signedOrder.headers.get('X-RateLimit-Policy')).toBe('reseller_order_write;w=60');
    expect(signedOrder.data.cards).toEqual(['W11-CARD-001']);

    // (c) 重放同一 Nonce 立即 401 拒绝
    const replayRes = await ctx.jsonRequest('/api/v1/reseller/order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Reseller-Agent': reseller.slug,
        'X-Reseller-Timestamp': nowSec,
        'X-Reseller-Nonce': nonce1,
        'X-Reseller-Signature': `sha256=${sig1}`,
      },
      body: orderBody,
    });
    expect(replayRes.status).toBe(401);

    // (d) 残缺签名头禁止降级为无签名鉴权（Fail-Closed）
    const downgradeRes = await ctx.jsonRequest('/api/v1/reseller/balance', {
      headers: {
        'X-API-Key': reseller.apiKey,
        'X-Reseller-Timestamp': nowSec,
      },
    });
    expect(downgradeRes.status).toBe(401);

    // (e) 超出 32KB 的畸形批采请求体直接 413 拦截
    const hugeRes = await ctx.request('/api/v1/reseller/order', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-API-Key': reseller.apiKey,
      },
      body: JSON.stringify({ product_id: productId, pad: 'X'.repeat(35_000) }),
    });
    expect(hugeRes.status).toBe(413);
  });

  it('2. RFC 5952 IPv6 规范化白名单去重比对与 CDK 兑换高频暴力枚举 429 拦截', async () => {
    expect(normalizeClientIpLiteral('2001:0db8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1');
    expect(normalizeClientIpLiteral('[2001:DB8::0001]')).toBe('2001:db8::1');

    const reseller = await setupResellerAgent('reseller-ipv6@example.com', 300);
    const subOrigin = `http://${reseller.slug}.localhost`;

    // 非法伪 IP 字面量被严格 400 拒绝
    const badWl = await ctx.jsonRequest(`${subOrigin}/api/agent/api-whitelist`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${reseller.token}` },
      body: JSON.stringify({ ip_whitelist: '999.999.999.999\n:::' }),
    });
    expect(badWl.status).toBe(400);

    // 等价 IPv6 全展开与压缩写法自动规范化并去重为 2 条标准记录
    const okWl = await ctx.jsonRequest<{ count: number; api_ip_whitelist: string }>(
      `${subOrigin}/api/agent/api-whitelist`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${reseller.token}` },
        body: JSON.stringify({
          ip_whitelist: '2001:0db8:0000:0000:0000:0000:0000:0001\n[2001:DB8::1]\n[::ffff:203.0.113.55]',
        }),
      }
    );
    expect(okWl.status).toBe(200);
    expect(okWl.data.count).toBe(2);
    expect(okWl.data.api_ip_whitelist).toBe('2001:db8::1\n203.0.113.55');

    // 客户端以展开 IPv6 访问白名单中的压缩 IPv6 -> 精确放行 200
    const allowV6 = await ctx.jsonRequest('/api/v1/reseller/balance', {
      headers: {
        'X-API-Key': reseller.apiKey,
        'CF-Connecting-IP': '2001:0db8:0:0:0:0:0:0001',
      },
    });
    expect(allowV6.status).toBe(200);

    // 非白名单 IPv6 -> 403 拦截
    const denyV6 = await ctx.jsonRequest('/api/v1/reseller/balance', {
      headers: {
        'X-API-Key': reseller.apiKey,
        'CF-Connecting-IP': '2001:db8::2',
      },
    });
    expect(denyV6.status).toBe(403);

    // CDK 兑换接口独立 12/60s 限流防暴力撞库
    for (let i = 0; i < 12; i++) {
      const attempt = await ctx.jsonRequest('/api/account/redeem-cdk', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${reseller.token}`,
          'CF-Connecting-IP': '198.51.100.88',
        },
        body: JSON.stringify({ code: `FAKE-CDK-${i}` }),
      });
      expect(attempt.status).toBe(404);
      expect(attempt.headers.get('X-RateLimit-Policy')).toBe('account_redeem_cdk;w=60');
    }
    const cdkLimited = await ctx.jsonRequest<{ code: string }>('/api/account/redeem-cdk', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${reseller.token}`,
        'CF-Connecting-IP': '198.51.100.88',
      },
      body: JSON.stringify({ code: 'FAKE-CDK-99' }),
    });
    expect(cdkLimited.status).toBe(429);
    expect(cdkLimited.data.code).toBe('RATE_LIMITED');
  });

  it('3. 钱包充值严禁分站直收、提现 TRC20/控制字符校验、零净额打款精确对账与子账本守恒巡检', async () => {
    // (a) 站内钱包充值与代理升级禁止路由至分站私有直收通道
    await expect(
      createPaymentIntent(ctx.env, {
        bizType: 'wallet_recharge',
        bizRef: 'RCG-ILLEGAL-DIRECT',
        userId: 1,
        siteAgentId: 1,
        paymentOwnerAgentId: 1,
        provider: 'stripe',
        amountCny: 100,
        subject: 'Illegal direct recharge',
        originUrl: 'http://localhost',
        returnUrl: 'http://localhost/account',
      })
    ).rejects.toThrow(/禁止路由至分站私有直收通道/);

    // 创建管理员并重新签发管理员会话以便执行提现审批与对账
    const adminReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'admin-w11@example.com', password: 'Password123!' }),
    });
    await ctx.db.update(users).set({ role: 'admin' }).where(eq(users.id, adminReg.data.user.id));
    const adminLogin = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'admin-w11@example.com', password: 'Password123!' }),
    });
    const adminHeaders = { Authorization: `Bearer ${adminLogin.data.token}` };

    // 配置 10% 提现手续费
    await ctx.db
      .insert(siteSettings)
      .values({ key: 'agent_withdrawal_fee_pct', value: '10' })
      .onConflictDoUpdate({ target: siteSettings.key, set: { value: '10' } });

    const reseller = await setupResellerAgent('wd-reconcile@example.com', 300);
    const subOrigin = `http://${reseller.slug}.localhost`;

    // (b) 拦截非法 TRC20 地址与控制字符注入
    const badTrc = await ctx.jsonRequest(`${subOrigin}/api/agent/withdrawals`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reseller.token}` },
      body: JSON.stringify({
        amount: 50,
        channel: 'usdt_trc20',
        account_info: '0xNotATronAddress',
      }),
    });
    expect(badTrc.status).toBe(400);

    const badCtrl = await ctx.jsonRequest(`${subOrigin}/api/agent/withdrawals`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reseller.token}` },
      body: JSON.stringify({
        amount: 50,
        channel: 'alipay',
        account_info: 'boss@alipay.com\r\nInjected:1',
      }),
    });
    expect(badCtrl.status).toBe(400);

    // 合法 TRC20 提现申请 ¥50（手续费 10% = ¥5，初始应打款净额 = ¥45）
    const wdCreated = await ctx.jsonRequest<{
      id: number;
      fee_amount: number;
      net_amount: number;
      balance: number;
    }>(`${subOrigin}/api/agent/withdrawals`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${reseller.token}` },
      body: JSON.stringify({
        amount: 50,
        channel: 'usdt_trc20',
        account_info: 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb',
        account_name: 'Wave11 Agent',
      }),
    });
    expect(wdCreated.status).toBe(201);
    expect(wdCreated.data.fee_amount).toBe(5);
    expect(wdCreated.data.net_amount).toBe(45);

    // (c) 冻结期间产生 ¥45 退款分润应收欠款，打款审批将实付净额 100% 抵扣至 ¥0.00
    await ctx.db.insert(refundCommissionRecoveries).values({
      orderNo: 'AH-W11-REFUND-OFFSET',
      beneficiaryAgentId: reseller.agentId,
      userId: reseller.userId,
      assessedAmount: 45,
      recoveredAmount: 0,
      receivableAmount: 45,
    });

    const approveRes = await ctx.jsonRequest<{
      ok: boolean;
      offset_amount: number;
      net_amount: number;
    }>(`/api/admin/withdrawals/${wdCreated.data.id}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ action: 'paid', admin_note: '全额欠款抵扣结清' }),
    });
    expect(approveRes.status).toBe(200);
    expect(approveRes.data.offset_amount).toBe(45);
    expect(approveRes.data.net_amount).toBe(0);

    // 验证代理端列表、管理端总览与财务对账报表的实付净额均为 0（不会回退虚增为 45）
    const agentWdList = await ctx.jsonRequest<{
      balance: number;
      withdrawals: Array<{ id: number; net_amount: number; status: string }>;
    }>(`${subOrigin}/api/agent/withdrawals`, {
      headers: { Authorization: `Bearer ${reseller.token}` },
    });
    expect(agentWdList.data.withdrawals[0]?.net_amount).toBe(0);

    const reconClean = await getFinanceReconciliation(ctx.env, '30');
    expect(reconClean.summary.withdrawal_fee_income).toBe(5);
    expect(reconClean.summary.paid_withdrawals).toBe(50);
    expect(reconClean.summary.paid_withdrawals_net).toBe(0);
    expect(reconClean.integrity_checks).toHaveLength(7);
    expect(reconClean.integrity_checks.every((c) => c.passed)).toBe(true);

    // (d) 注入孤立已用 CDK（缺少 wallet_transactions cdk 入账流水），即使总余额未变也被子账本巡检精准捕获
    await ctx.db.insert(rechargeCdks).values({
      code: 'W11-ORPHAN-CDK-001',
      amount: 88,
      status: 'used',
      usedByUserId: reseller.userId,
      usedByEmail: 'wd-reconcile@example.com',
    });
    const reconTampered = await getFinanceReconciliation(ctx.env, '30');
    const walletChk = reconTampered.integrity_checks.find((c) => c.key === 'wallet_ledger_conservation');
    expect(walletChk?.passed).toBe(false);
    expect(walletChk?.count).toBeGreaterThanOrEqual(1);

    // 清理异常注入行并验证孤立提现记录同样可被捕获
    await ctx.db.delete(rechargeCdks).where(eq(rechargeCdks.code, 'W11-ORPHAN-CDK-001'));
    const [orphanWd] = await ctx.db
      .insert(agentWithdrawals)
      .values({
        agentId: reseller.agentId,
        userId: reseller.userId,
        amount: 30,
        channel: 'alipay',
        accountInfo: 'orphan@alipay.com',
        status: 'pending',
      })
      .returning();
    const reconOrphanWd = await getFinanceReconciliation(ctx.env, '30');
    expect(reconOrphanWd.integrity_checks.find((c) => c.key === 'wallet_ledger_conservation')?.passed).toBe(
      false
    );
    await ctx.db.delete(agentWithdrawals).where(eq(agentWithdrawals.id, orphanWd.id));
  });
});
