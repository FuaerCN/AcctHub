import { eq } from 'drizzle-orm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  agents,
  agentTiers,
  categories,
  categoryGroups,
  commissionLedger,
  orders,
  passwordResetCodes,
  paymentIntents,
  paymentPlugins,
  productCards,
  products,
  promoTransactions,
  tenantDomains,
  users,
  walletEvents,
} from '../../worker/db/schema/index';
import { readWalletEvent } from '../../worker/domains/account/wallet-event.repo';
import { balanceOrderRiskFlashSaleKey } from '../../worker/domains/orders/orders.balance-recovery.repo';
import { runScheduledFinanceSentinel } from '../../worker/domains/risk/risk.service';
import { sha256Hex } from '../../worker/infra/crypto';
import { saveSiteMailConfig } from '../../worker/infra/mail';
import { resetRateLimitBucketsForTest } from '../../worker/infra/security';
import { createTestApp, type TestAppContext } from './helpers/test-app';

describe('第一期：5维反盗刷风控、发卡增强与商用闭环集成测试', () => {
  let ctx: TestAppContext;
  let adminHeaders: { Authorization: string };
  let productId: number;
  let buyerHeaders: { Authorization: string };
  let buyerUserId: number;
  let sentEmails: Array<{ to?: string; subject?: string; text?: string }>;

  beforeEach(async () => {
    resetRateLimitBucketsForTest();
    sentEmails = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input.toString();
        if (url.includes('mail-relay.example.com')) {
          const payload = JSON.parse(String(init?.body || '{}')) as {
            to?: string;
            subject?: string;
            text?: string;
          };
          sentEmails.push(payload);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      })
    );

    ctx = createTestApp();
    adminHeaders = await ctx.adminHeaders();

    const [group] = await ctx.db
      .insert(categoryGroups)
      .values({ slug: 'g-risk', name: '风控大类', sortOrder: 1, isActive: 1 })
      .returning();
    const [cat] = await ctx.db
      .insert(categories)
      .values({ groupId: group.id, slug: 'c-risk', name: '风控分类', sortOrder: 1, isActive: 1 })
      .returning();
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'p-risk',
        title: 'AI 高级会员号',
        basePrice: 100,
        costPrice: 50,
        stockMode: 'cards',
        specsJson: JSON.stringify([{ id: 'std', name: '标准月卡', price: 100 }]),
        isActive: 1,
      })
      .returning();
    productId = prod.id;

    await saveSiteMailConfig(ctx.env, 0, {
      enabled: true,
      auto_send_order: true,
      provider: 'custom_webhook',
      from_name: 'AcctHubSec',
      from_email: 'noreply@example.com',
      api_endpoint: 'https://mail-relay.example.com/send',
      order_email_subject_tpl: '【自定义】{{order_no}} - {{product_title}}',
      order_email_body_tpl: '卡密明细:\n{{cards}}',
    });

    const reg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'buyer-risk@example.com',
        password: 'Password123!',
        display_name: 'BuyerRisk',
      }),
    });
    expect(reg.status).toBe(200);
    buyerUserId = reg.data.user.id;
    buyerHeaders = { Authorization: `Bearer ${reg.data.token}` };
    const topup = await ctx.jsonRequest(`/api/admin/members/${buyerUserId}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 5000, reason: '测试初始充值' }),
    });
    expect(topup.status).toBe(200);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    ctx.close();
  });

  it('IP/CIDR 黑名单拦单 + 一键紧急模式切 hold_delivery 拦截不吐卡密并连发 3 封告警邮件 + 管理员放行后自动发卡', async () => {
    // 导入 2 张普通卡密
    const imp = await ctx.jsonRequest<{ imported: number }>(`/api/admin/products/${productId}/cards`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ spec_id: 'std', lines: 'SECRET-CARD-001\nSECRET-CARD-002' }),
    });
    expect(imp.status).toBe(200);
    expect(imp.data.imported).toBe(2);

    // 1. 拉黑 CIDR 网段 203.0.113.0/24 并验证拦截该网段 IP 下单
    const addIp = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/risk/ip-blacklist', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ip_pattern: '203.0.113.0/24', reason: '盗刷脚本网段' }),
    });
    expect(addIp.status).toBe(201);

    const blockedOrder = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: { ...buyerHeaders, 'CF-Connecting-IP': '203.0.113.42' },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(blockedOrder.status).toBe(403);

    // 2. 切换一键紧急暂停自动发卡（hold_delivery），验证触发 3 封独立主题紧急邮件
    sentEmails = [];
    const sw = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '排查可疑交易' }),
    });
    expect(sw.status).toBe(200);
    const alertSubjects = sentEmails.map((m) => m.subject || '');
    expect(alertSubjects.filter((s) => s.includes('1/3')).length).toBe(1);
    expect(alertSubjects.filter((s) => s.includes('2/3')).length).toBe(1);
    expect(alertSubjects.filter((s) => s.includes('3/3')).length).toBe(1);

    // 3. 正常 IP 下单在 hold_delivery 模式下应转入 risk_review 且不会吐出卡密
    const heldRes = await ctx.jsonRequest<{
      order: { order_no: string; status: string; delivered_payload: string };
    }>('/api/orders', {
      method: 'POST',
      headers: { ...buyerHeaders, 'CF-Connecting-IP': '198.51.100.7' },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(heldRes.status).toBe(200);
    expect(heldRes.data.order.status).toBe('risk_review');
    expect(heldRes.data.order.delivered_payload).toBe('');

    // 确认卡密仍保持 2 张未售
    const cardsBefore = await ctx.db.select().from(productCards).where(eq(productCards.productId, productId));
    expect(cardsBefore.every((c) => c.status === 'available')).toBe(true);

    // 4. 管理员在订单检索与详情中看到买家 IP 与风控原因，并一键放行发卡
    const searchRes = await ctx.jsonRequest<{ items: Array<{ order_no: string; buyer_ip: string }> }>(
      '/api/admin/orders/search?status=risk_review',
      { headers: adminHeaders }
    );
    expect(searchRes.status).toBe(200);
    expect(searchRes.data.items.length).toBe(1);
    expect(searchRes.data.items[0].buyer_ip).toBe('198.51.100.7');

    const approveRes = await ctx.jsonRequest<{ ok: boolean; status: string; delivered_payload: string }>(
      `/api/admin/orders/${encodeURIComponent(heldRes.data.order.order_no)}/approve-risk`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ note: '人工核验正常放行' }),
      }
    );
    expect(approveRes.status).toBe(200);
    expect(approveRes.data.status).toBe('delivered');
    expect(approveRes.data.delivered_payload).toBe('SECRET-CARD-001');

    // 5. 卡密反查归属订单 & 导出未售 TXT
    const lookupRes = await ctx.jsonRequest<{
      matches: Array<{ order_no: string | null; contact_email?: string; buyer_ip?: string }>;
    }>('/api/admin/cards/lookup?q=SECRET-CARD-001', { headers: adminHeaders });
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.data.matches.length).toBe(1);
    expect(lookupRes.data.matches[0].order_no).toBe(heldRes.data.order.order_no);
    expect(lookupRes.data.matches[0].buyer_ip).toBe('198.51.100.7');

    const exportRes = await ctx.request(`/api/admin/products/${productId}/cards/export?spec_id=std`, {
      headers: adminHeaders,
    });
    expect(exportRes.status).toBe(200);
    expect(await exportRes.text()).toBe('SECRET-CARD-002');

    // 6. 7×24 财务守恒哨兵执行通过
    const sentinel = await runScheduledFinanceSentinel(ctx.env);
    expect(sentinel.healthy).toBe(true);
  });

  it('循环卡密重复发卡不置已售 + 单商品起购/限购/强制登录 + 支付通道买家附加费率与分润隔离', async () => {
    // 1. 导入循环卡密并自动去重
    const imp = await ctx.jsonRequest<{ imported: number; duplicates: number }>(
      `/api/admin/products/${productId}/cards`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          spec_id: 'std',
          lines: 'LOOP-VIP-TOKEN-999\nLOOP-VIP-TOKEN-999',
          is_loop: true,
          dedupe: true,
        }),
      }
    );
    expect(imp.status).toBe(200);
    expect(imp.data.imported).toBe(1);
    expect(imp.data.duplicates).toBe(1);

    // 设置单商品风控规则：最低起购 2 件、单笔限购 3 件、仅限登录购买
    const upd = await ctx.jsonRequest(`/api/admin/products/${productId}`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ min_quantity: 2, max_quantity: 3, require_login: true }),
    });
    expect(upd.status).toBe(200);

    // 先启用 epay 并配置 3% 买家附加手续费率（upsert 确保测试库中存在该通道记录）
    await ctx.db
      .insert(paymentPlugins)
      .values({
        id: 'epay',
        name: '易支付',
        description: '测试易支付',
        enabled: 1,
        configJson: JSON.stringify({
          api_url: 'https://pay.example.com',
          pid: '1001',
          key: 'k',
          fee_rate_pct: '3',
        }),
      })
      .onConflictDoUpdate({
        target: paymentPlugins.id,
        set: {
          enabled: 1,
          configJson: JSON.stringify({
            api_url: 'https://pay.example.com',
            pid: '1001',
            key: 'k',
            fee_rate_pct: '3',
          }),
        },
      });

    // 游客下单应被强制登录拦截
    const guestFail = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 2,
        contact_email: 'guest@example.com',
        payment_method: 'epay',
      }),
    });
    expect(guestFail.status).toBe(401);

    // 数量低于起购数 2 应被拦截
    const minFail = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(minFail.status).toBe(400);

    // 数量超过限购数 3 应被拦截
    const maxFail = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 4,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(maxFail.status).toBe(400);

    // 连续买 2 单（每单 2 件），验证循环卡密可反复发卡且库中仍为 available
    for (let i = 0; i < 2; i++) {
      const okOrder = await ctx.jsonRequest<{
        order: { status: string; delivered_payload: string };
      }>('/api/orders', {
        method: 'POST',
        headers: buyerHeaders,
        body: JSON.stringify({
          product_id: productId,
          spec_id: 'std',
          quantity: 2,
          contact_email: 'buyer-risk@example.com',
          payment_method: 'balance',
        }),
      });
      expect(okOrder.status).toBe(200);
      expect(okOrder.data.order.status).toBe('delivered');
      expect(okOrder.data.order.delivered_payload).toBe('LOOP-VIP-TOKEN-999\nLOOP-VIP-TOKEN-999');
    }
    const loopCards = await ctx.db.select().from(productCards).where(eq(productCards.productId, productId));
    expect(loopCards.length).toBe(1);
    expect(loopCards[0].status).toBe('available');
    expect(loopCards[0].isLoop).toBe(1);

    // 2. 配置 epay 买家附加手续费率 3%，验证 bootstrap 暴露与异步收单金额
    await ctx.db
      .update(paymentPlugins)
      .set({
        enabled: 1,
        configJson: JSON.stringify({
          api_url: 'https://pay.example.com',
          pid: '1001',
          key: 'k',
          fee_rate_pct: '3',
        }),
      })
      .where(eq(paymentPlugins.id, 'epay'));

    const boot = await ctx.jsonRequest<{ payment_methods: Array<{ id: string; fee_rate_pct?: number }> }>(
      '/api/storefront/bootstrap'
    );
    expect(boot.status).toBe(200);
    const epayMeta = boot.data.payment_methods.find((m) => m.id === 'epay');
    expect(epayMeta?.fee_rate_pct).toBe(3);

    const asyncOrder = await ctx.jsonRequest<{
      order: { order_no: string; total_amount: number; payment_fee_amount: number };
      payment_intent: { amount_cny: number };
    }>('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 2,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'epay',
      }),
    });
    expect(asyncOrder.status).toBe(200);
    // 商品折后实付 200，通道附加费 3% = 6，网关收单 206（不会污染商品实付与分润基数）
    expect(asyncOrder.data.order.total_amount).toBe(200);
    expect(asyncOrder.data.order.payment_fee_amount).toBe(6);
    expect(asyncOrder.data.payment_intent.amount_cny).toBe(206);

    // 3. 人工发货/掉单补单（pending_payment 订单人工核账补发）
    const manualRes = await ctx.jsonRequest<{ ok: boolean; status: string; delivered_payload: string }>(
      `/api/admin/orders/${encodeURIComponent(asyncOrder.data.order.order_no)}/manual-confirm`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({
          manual_payload: 'MANUAL-RECOVERY-CARD-888',
          note: '支付宝掉单人工核账补单',
        }),
      }
    );
    expect(manualRes.status).toBe(200);
    expect(manualRes.data.status).toBe('delivered');
    expect(manualRes.data.delivered_payload).toBe('MANUAL-RECOVERY-CARD-888');
    const [orderRow] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, asyncOrder.data.order.order_no));
    expect(orderRow.status).toBe('delivered');
  });

  it('忘记密码 6 位验证码重置 + 吊销旧会话 + 会员改密 + 管理员代重置会员密码闭环', async () => {
    // 1. 请求忘记密码验证码
    const reqReset = await ctx.jsonRequest<{ ok: boolean }>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'buyer-risk@example.com' }),
    });
    expect(reqReset.status).toBe(200);
    expect(sentEmails.some((m) => (m.subject || '').includes('密码重置验证码'))).toBe(true);

    // 写入已知验证码校验并重置密码
    const knownCode = '654321';
    const knownHash = await sha256Hex(`pwd-reset:0:buyer-risk@example.com:${knownCode}`);
    await ctx.db
      .update(passwordResetCodes)
      .set({ codeHash: knownHash })
      .where(eq(passwordResetCodes.userId, buyerUserId));

    const confirmRes = await ctx.jsonRequest<{ ok: boolean }>('/api/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify({
        email: 'buyer-risk@example.com',
        code: knownCode,
        new_password: 'NewPassword2026!',
      }),
    });
    expect(confirmRes.status).toBe(200);

    // 旧会话必须已失效
    const oldMe = await ctx.jsonRequest<{ user: unknown }>('/api/auth/me', { headers: buyerHeaders });
    expect(oldMe.data.user).toBeNull();

    // 使用新密码登录
    const loginNew = await ctx.jsonRequest<{ token: string }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email: 'buyer-risk@example.com', password: 'NewPassword2026!' }),
    });
    expect(loginNew.status).toBe(200);

    // 2. 会员自行改密
    const chg = await ctx.jsonRequest<{ ok: boolean; token: string }>('/api/auth/change-password', {
      method: 'POST',
      headers: { Authorization: `Bearer ${loginNew.data.token}` },
      body: JSON.stringify({ current_password: 'NewPassword2026!', new_password: 'SelfChanged2026!' }),
    });
    expect(chg.status).toBe(200);
    expect(chg.data.token).toBeTruthy();

    // 3. 总控管理员代重置会员密码并立即吊销该会员活跃会话
    const adminReset = await ctx.jsonRequest<{ ok: boolean }>(`/api/admin/members/${buyerUserId}/password`, {
      method: 'PUT',
      headers: adminHeaders,
      body: JSON.stringify({ new_password: 'AdminReset2026!' }),
    });
    expect(adminReset.status).toBe(200);

    const revokedMe = await ctx.jsonRequest<{ user: unknown }>('/api/auth/me', {
      headers: { Authorization: `Bearer ${chg.data.token}` },
    });
    expect(revokedMe.data.user).toBeNull();
  });

  it('M8 & M1 加固：IPv6 展开与 CIDR 匹配拦单，且 forgot-password 对黑名单与不存在邮箱返回统一结构防枚举', async () => {
    // 1) 添加 IPv6 CIDR 黑名单 2001:db8:abcd::/48
    const addIpv6 = await ctx.jsonRequest<{ ok: boolean }>('/api/admin/risk/ip-blacklist', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ ip_pattern: '2001:db8:abcd::/48', reason: 'IPv6 测试网段' }),
    });
    expect(addIpv6.status).toBe(201);

    // 同一网段的展开形式 IPv6 请求下单必须被拦截（403）
    const blockedV6 = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: { ...buyerHeaders, 'CF-Connecting-IP': '2001:0db8:abcd:0001::0042' },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(blockedV6.status).toBe(403);

    // 网段外 IPv6 放行通过风控（虽因无库存可能报 409，但绝非 403 IP 拦截）
    const outsideV6 = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: { ...buyerHeaders, 'CF-Connecting-IP': '2001:db8:ffff::1' },
      body: JSON.stringify({
        product_id: productId,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(outsideV6.status).not.toBe(403);

    // 2) forgot-password 对黑名单邮箱、不存在邮箱与正常邮箱返回一致状态码与字段结构（无 mail_sent 枚举泄密）
    await ctx.db.insert(users).values({
      siteAgentId: 0,
      email: 'blocked-reset@example.com',
      displayName: 'Blacklisted User',
      passwordHash: 'locked-hash',
      role: 'user',
      status: 'blacklisted',
    });

    const resetBlocked = await ctx.jsonRequest<Record<string, unknown>>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'blocked-reset@example.com' }),
    });
    const resetMissing = await ctx.jsonRequest<Record<string, unknown>>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'not-exist-user@example.com' }),
    });
    const resetValid = await ctx.jsonRequest<Record<string, unknown>>('/api/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify({ email: 'buyer-risk@example.com' }),
    });

    expect(resetBlocked.status).toBe(200);
    expect(resetMissing.status).toBe(200);
    expect(resetValid.status).toBe(200);
    expect(resetBlocked.data).toEqual(resetMissing.data);
    expect(resetMissing.data).toEqual(resetValid.data);
    expect(Object.keys(resetValid.data)).not.toContain('mail_sent');
  });

  it('风控放行直收与秒杀闭环：余额不足拒放(402)→充值放行扣底价+占秒杀+派b2b_api极差→满额拒放(409)', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [parentTier] = await ctx.db
      .insert(agentTiers)
      .values({ code: 'rk_p', name: '总代', levelRank: 3, discountRate: 0.6 })
      .returning();
    const [childTier] = await ctx.db
      .insert(agentTiers)
      .values({ code: 'rk_c', name: '子站', levelRank: 2, discountRate: 0.8, allowOwnPayment: 1 })
      .returning();
    const [parentUser] = await ctx.db
      .insert(users)
      .values({
        email: 'rk-parent@example.com',
        displayName: 'Parent',
        passwordHash: 'x',
        role: 'agent',
        balance: 0,
      })
      .returning();
    const [parentAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: parentUser.id,
        tierId: parentTier.id,
        ancestorPath: '/',
        slug: 'rk-parent',
        brandName: 'RKParent',
        apiKey: 'ak-rk-parent',
        status: 'active',
      })
      .returning();
    const [sellerUser] = await ctx.db
      .insert(users)
      .values({
        email: 'rk-seller@example.com',
        displayName: 'Seller',
        passwordHash: 'x',
        role: 'agent',
        balance: 50,
      })
      .returning();
    const [sellerAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: sellerUser.id,
        tierId: childTier.id,
        parentAgentId: parentAgent.id,
        ancestorPath: `/${parentAgent.id}/`,
        slug: 'rk-seller',
        brandName: 'RKSeller',
        apiKey: 'ak-rk-seller',
        allowOwnPaymentOverride: 1,
        status: 'active',
      })
      .returning();

    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'rk-flash-dc-prod',
        title: '直收秒杀风控商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 85,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    await ctx.db.insert(productCards).values([
      { productId: flashProd.id, specId: 'std', cardContent: 'FLASH-DC-CARD-1', status: 'available' },
      { productId: flashProd.id, specId: 'std', cardContent: 'FLASH-DC-CARD-2', status: 'available' },
    ]);

    const snap = JSON.stringify({
      fulfillment: {
        specId: 'std',
        stockMode: 'cards',
        deliveryType: 'auto',
        upstreamOnly: false,
        mainUnitPrice: 100,
        isFlashSale: true,
      },
    });
    const orderNo1 = 'AH-RK-DC-1';
    const orderNo2 = 'AH-RK-DC-2';
    await ctx.db.insert(orders).values([
      {
        orderNo: orderNo1,
        publicOrderNo: 'PUB-RK-1',
        userId: buyerUserId,
        agentId: sellerAgent.id,
        tenantSlug: sellerAgent.slug,
        contactEmail: 'buyer-risk@example.com',
        productId: flashProd.id,
        productOwnerAgentId: 0,
        settlementMode: 'tenant_direct_collect',
        productTitle: flashProd.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 85,
        totalAmount: 85,
        paymentMethod: 'epay',
        paymentIntentNo: 'INT-RK-1',
        status: 'risk_review',
      },
      {
        orderNo: orderNo2,
        publicOrderNo: 'PUB-RK-2',
        userId: buyerUserId,
        agentId: sellerAgent.id,
        tenantSlug: sellerAgent.slug,
        contactEmail: 'buyer-risk@example.com',
        productId: flashProd.id,
        productOwnerAgentId: 0,
        settlementMode: 'tenant_direct_collect',
        productTitle: flashProd.title,
        specId: 'std',
        specName: '标准版',
        quantity: 1,
        unitPrice: 85,
        totalAmount: 85,
        paymentMethod: 'epay',
        paymentIntentNo: 'INT-RK-2',
        status: 'risk_review',
      },
    ]);
    await ctx.db.insert(paymentIntents).values([
      {
        intentNo: 'INT-RK-1',
        bizType: 'order',
        bizRef: orderNo1,
        userId: buyerUserId,
        siteAgentId: sellerAgent.id,
        paymentOwnerAgentId: sellerAgent.id,
        settlementMode: 'tenant_direct_collect',
        provider: 'epay',
        amountCny: 85,
        payAmount: 85,
        status: 'paid',
        fulfillStatus: 'done',
        payloadJson: snap,
        expiresAt: '2099-01-01 00:00:00',
      },
      {
        intentNo: 'INT-RK-2',
        bizType: 'order',
        bizRef: orderNo2,
        userId: buyerUserId,
        siteAgentId: sellerAgent.id,
        paymentOwnerAgentId: sellerAgent.id,
        settlementMode: 'tenant_direct_collect',
        provider: 'epay',
        amountCny: 85,
        payAmount: 85,
        status: 'paid',
        fulfillStatus: 'done',
        payloadJson: snap,
        expiresAt: '2099-01-01 00:00:00',
      },
    ]);

    // 1. 站长余额 50 < 80 底价：放行应返回 402，且必须回滚秒杀名额与恢复 risk_review 状态
    const lowBalRes = await ctx.jsonRequest(`/api/admin/orders/${orderNo1}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(lowBalRes.status).toBe(402);
    const [ordAfterFail] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo1));
    const [prodAfterFail] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    expect(ordAfterFail.status).toBe('risk_review');
    expect(prodAfterFail.flashSaleSold).toBe(0);

    // 2. 给站长充值 100（余额 150）后再次放行：扣底价 80、发卡、占秒杀 +1、上级按 b2b_api 收极差 20
    await ctx.jsonRequest(`/api/admin/members/${sellerUser.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 100, reason: '站长补款' }),
    });
    const okRes = await ctx.jsonRequest<{ ok: boolean; status: string; delivered_payload: string }>(
      `/api/admin/orders/${orderNo1}/approve-risk`,
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({ note: '补款后放行' }) }
    );
    expect(okRes.status).toBe(200);
    expect(okRes.data.status).toBe('delivered');
    expect(okRes.data.delivered_payload).toBe('FLASH-DC-CARD-1');

    const [sellerAfter] = await ctx.db.select().from(users).where(eq(users.id, sellerUser.id));
    const [parentAfter] = await ctx.db.select().from(users).where(eq(users.id, parentUser.id));
    const [prodAfterOk] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    const ledgers = await ctx.db
      .select()
      .from(commissionLedger)
      .where(eq(commissionLedger.orderNo, orderNo1));
    expect(sellerAfter.balance).toBe(70);
    expect(parentAfter.balance).toBe(20);
    expect(prodAfterOk.flashSaleSold).toBe(1);
    expect(ledgers).toHaveLength(1);
    expect(ledgers[0].rewardType).toBe('b2b_wholesale_spread');
    expect(ledgers[0].amount).toBe(20);

    // 重复放行返回 409
    const dupRes = await ctx.jsonRequest(`/api/admin/orders/${orderNo1}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(dupRes.status).toBe(409);

    // 3. 秒杀名额已满（limit=1, sold=1）：orderNo2 拒绝放行（409），且不扣底价
    const soldOutRes = await ctx.jsonRequest(`/api/admin/orders/${orderNo2}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(soldOutRes.status).toBe(409);
    const [sellerAfterSoldOut] = await ctx.db.select().from(users).where(eq(users.id, sellerUser.id));
    const [ord2After] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo2));
    expect(sellerAfterSoldOut.balance).toBe(70);
    expect(ord2After.status).toBe('risk_review');
  });

  it('无 paymentIntent 即时余额秒杀风控单满额(sold_out)拒放(409)且不扣库不乱退余额；售罄后原价普通风控单正常放行(200)', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'instant-balance-flash-risk',
        title: '即时余额秒杀风控测试商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    await ctx.db.insert(productCards).values([
      { productId: flashProd.id, specId: 'std', cardContent: 'INST-FLASH-CARD-1', status: 'available' },
      { productId: flashProd.id, specId: 'std', cardContent: 'INST-FLASH-CARD-2', status: 'available' },
    ]);

    // 另一位正常买家（用于在不触发风控时抢满唯一的秒杀名额）
    const reg2 = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'buyer-flash-normal@example.com',
        password: 'Password123!',
        display_name: 'NormalFlashBuyer',
      }),
    });
    expect(reg2.status).toBe(200);
    await ctx.jsonRequest(`/api/admin/members/${reg2.data.user.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 500, reason: '正常买家充值' }),
    });
    const buyer2Headers = { Authorization: `Bearer ${reg2.data.token}` };

    const [buyerBefore] = await ctx.db.select().from(users).where(eq(users.id, buyerUserId));
    const initialBalance = buyerBefore.balance;

    // 1. 开启 hold_delivery 紧急风控，让第一笔即时余额秒杀单（无 paymentIntent）扣款 60 并进入 risk_review
    const holdRes = await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '秒杀风控演练' }),
    });
    expect(holdRes.status).toBe(200);

    const heldFlashOrder = await ctx.jsonRequest<{
      order: { order_no: string; status: string; unit_price: number; total_amount: number };
      balance: number;
    }>('/api/orders', {
      method: 'POST',
      headers: { ...buyerHeaders, 'Idempotency-Key': 'idem-inst-flash-1' },
      body: JSON.stringify({
        product_id: flashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(heldFlashOrder.status).toBe(200);
    expect(heldFlashOrder.data.order.status).toBe('risk_review');
    expect(heldFlashOrder.data.order.unit_price).toBe(60);
    expect(heldFlashOrder.data.order.total_amount).toBe(60);
    expect(heldFlashOrder.data.balance).toBe(initialBalance - 60);

    const [heldFlashRow] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, heldFlashOrder.data.order.order_no));
    expect(heldFlashRow?.paymentIntentNo).toBeNull();

    // 2. 切回 normal，让买家 2 正常下单抢走唯一秒杀名额（sold=1, limit=1）
    const normalRes = await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '恢复正常' }),
    });
    expect(normalRes.status).toBe(200);

    const normalFlashOrder = await ctx.jsonRequest<{
      order: { order_no: string; status: string; unit_price: number; delivered_payload: string };
    }>('/api/orders', {
      method: 'POST',
      headers: { ...buyer2Headers, 'Idempotency-Key': 'idem-inst-flash-2' },
      body: JSON.stringify({
        product_id: flashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-flash-normal@example.com',
        payment_method: 'balance',
      }),
    });
    expect(normalFlashOrder.status).toBe(200);
    expect(normalFlashOrder.data.order.status).toBe('delivered');
    expect(normalFlashOrder.data.order.unit_price).toBe(60);

    // 3. 再切回 hold_delivery，让买家 1 在秒杀售罄后按原价 100 下单并进入 risk_review
    const holdAgainRes = await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '售罄后原价单风控演练' }),
    });
    expect(holdAgainRes.status).toBe(200);

    const heldRegularOrder = await ctx.jsonRequest<{
      order: { order_no: string; status: string; unit_price: number };
      balance: number;
    }>('/api/orders', {
      method: 'POST',
      headers: { ...buyerHeaders, 'Idempotency-Key': 'idem-inst-regular-3' },
      body: JSON.stringify({
        product_id: flashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(heldRegularOrder.status).toBe(200);
    expect(heldRegularOrder.data.order.status).toBe('risk_review');
    expect(heldRegularOrder.data.order.unit_price).toBe(100);
    expect(heldRegularOrder.data.balance).toBe(initialBalance - 160);

    // 4. 审批第一笔无 paymentIntent 的秒杀风控单：因名额已满必须返回 409，不扣剩余卡密且不错误回退买家余额
    const rejectSoldOut = await ctx.jsonRequest(
      `/api/admin/orders/${heldFlashOrder.data.order.order_no}/approve-risk`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      }
    );
    expect(rejectSoldOut.status).toBe(409);

    const [buyerAfterReject] = await ctx.db.select().from(users).where(eq(users.id, buyerUserId));
    const [flashRowAfterReject] = await ctx.db
      .select()
      .from(orders)
      .where(eq(orders.orderNo, heldFlashOrder.data.order.order_no));
    const [prodAfterReject] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    const availCardsAfterReject = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.productId, flashProd.id));
    expect(buyerAfterReject.balance).toBe(initialBalance - 160);
    expect(flashRowAfterReject.status).toBe('risk_review');
    expect(prodAfterReject.flashSaleSold).toBe(1);
    expect(availCardsAfterReject.filter((c) => c.status === 'available')).toHaveLength(1);

    // 5. 审批售罄后按原价下单的普通风控单：不得误判为秒杀单，应正常放行返回 200 并发出最后 1 张卡密
    const approveRegular = await ctx.jsonRequest<{ ok: boolean; status: string; delivered_payload: string }>(
      `/api/admin/orders/${heldRegularOrder.data.order.order_no}/approve-risk`,
      {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({ note: '原价普通风控单放行' }),
      }
    );
    expect(approveRegular.status).toBe(200);
    expect(approveRegular.data.status).toBe('delivered');
    expect(approveRegular.data.delivered_payload).toBe('INST-FLASH-CARD-2');

    const [prodAfterRegular] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    expect(prodAfterRegular.flashSaleSold).toBe(1);
  });

  it('秒杀风控场景1：即时秒杀风控单全生命周期（写入标记→满额409保留标记→扩容后二次放行200清理标记）', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'flash-lifecycle-1',
        title: '秒杀风控生命周期商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      { productId: flashProd.id, specId: 'std', cardContent: 'LC-CARD-1', status: 'available' },
      { productId: flashProd.id, specId: 'std', cardContent: 'LC-CARD-2', status: 'available' },
    ]);

    const reg2 = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'buyer-lc-2@example.com',
        password: 'Password123!',
        display_name: 'BuyerLC2',
      }),
    });
    expect(reg2.status).toBe(200);
    await ctx.jsonRequest(`/api/admin/members/${reg2.data.user.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 500, reason: '充值' }),
    });
    const buyer2Headers = { Authorization: `Bearer ${reg2.data.token}` };

    // 1. hold_delivery 下秒杀下单进入 risk_review，必须原子写入持久化秒杀标记
    expect(
      (
        await ctx.jsonRequest('/api/admin/risk/emergency', {
          method: 'POST',
          headers: adminHeaders,
          body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '风控演练' }),
        })
      ).status
    ).toBe(200);

    const heldRes = await ctx.jsonRequest<{ order: { order_no: string; status: string } }>('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: flashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(heldRes.status).toBe(200);
    expect(heldRes.data.order.status).toBe('risk_review');
    const orderNo = heldRes.data.order.order_no;
    const marker1 = await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(orderNo));
    expect(marker1).toBeTruthy();
    expect(marker1?.amount).toBe(1);

    // 2. 切回 normal 让买家 2 抢光唯一名额，随后首次 approve-risk 返回 409 且标记必须保留
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '恢复' }),
    });
    const buyer2Res = await ctx.jsonRequest<{ order: { status: string } }>('/api/orders', {
      method: 'POST',
      headers: buyer2Headers,
      body: JSON.stringify({
        product_id: flashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-lc-2@example.com',
        payment_method: 'balance',
      }),
    });
    expect(buyer2Res.status).toBe(200);
    expect(buyer2Res.data.order.status).toBe('delivered');

    const fail409 = await ctx.jsonRequest(`/api/admin/orders/${orderNo}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(fail409.status).toBe(409);
    expect(await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(orderNo))).toBeTruthy();

    // 3. 扩容 flashSaleLimit = 2 后二次 approve-risk：200 放行，flashSaleSold === 2，标记已清理
    await ctx.db.update(products).set({ flashSaleLimit: 2 }).where(eq(products.id, flashProd.id));
    const ok200 = await ctx.jsonRequest<{ status: string; delivered_payload: string }>(
      `/api/admin/orders/${orderNo}/approve-risk`,
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({ note: '扩容后二次放行' }) }
    );
    expect(ok200.status).toBe(200);
    expect(ok200.data.status).toBe('delivered');
    expect(ok200.data.delivered_payload).toBe('LC-CARD-2');

    const [prodAfter] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    expect(prodAfter.flashSaleSold).toBe(2);
    const [markerAfter] = await ctx.db
      .select()
      .from(walletEvents)
      .where(eq(walletEvents.eventKey, balanceOrderRiskFlashSaleKey(orderNo)));
    expect(markerAfter).toBeUndefined();
  });

  it('秒杀风控场景2：放行失败（缺货）恢复 risk_review 绝不丢失秒杀标记，防二次放行绕过秒杀限购', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [flashProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'flash-rollback-keep-marker',
        title: '放行失败保留标记测试商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    const [onlyCard] = await ctx.db
      .insert(productCards)
      .values({ productId: flashProd.id, specId: 'std', cardContent: 'RB-CARD-1', status: 'available' })
      .returning();

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '演练' }),
    });
    const heldRes = await ctx.jsonRequest<{ order: { order_no: string } }>('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: flashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(heldRes.status).toBe(200);
    const orderNo = heldRes.data.order.order_no;

    // 临时置灰唯一可用卡密触发首次放行因缺货失败（409）并恢复 risk_review
    await ctx.db.update(productCards).set({ status: 'quarantined' }).where(eq(productCards.id, onlyCard.id));
    const failNoStock = await ctx.jsonRequest(`/api/admin/orders/${orderNo}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(failNoStock.status).toBe(409);

    const [ordAfterFail] = await ctx.db.select().from(orders).where(eq(orders.orderNo, orderNo));
    const [prodAfterFail] = await ctx.db.select().from(products).where(eq(products.id, flashProd.id));
    expect(ordAfterFail.status).toBe('risk_review');
    expect(prodAfterFail.flashSaleSold).toBe(0);
    expect(await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(orderNo))).toBeTruthy();

    // 恢复卡密并让正常买家抢光唯一秒杀名额，再补第 2 张卡密，二次放行仍必须被 409 拦截
    await ctx.db.update(productCards).set({ status: 'available' }).where(eq(productCards.id, onlyCard.id));
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '恢复' }),
    });
    const reg2 = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'buyer-rb-2@example.com',
        password: 'Password123!',
        display_name: 'BuyerRB2',
      }),
    });
    await ctx.jsonRequest(`/api/admin/members/${reg2.data.user.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 500, reason: '充值' }),
    });
    const normalOrder = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg2.data.token}` },
      body: JSON.stringify({
        product_id: flashProd.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-rb-2@example.com',
        payment_method: 'balance',
      }),
    });
    expect(normalOrder.status).toBe(200);

    await ctx.db
      .insert(productCards)
      .values({ productId: flashProd.id, specId: 'std', cardContent: 'RB-CARD-2', status: 'available' });

    const secondApprove = await ctx.jsonRequest(`/api/admin/orders/${orderNo}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(secondApprove.status).toBe(409);
  });

  it('秒杀风控场景3：售罄后代理批发价/阶梯批发价/会员价（含与秒杀等值会员价）普通风控单零误杀 200', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [tier90] = await ctx.db
      .insert(agentTiers)
      .values({ code: 't90_no_false', name: '9折代理', levelRank: 1, discountRate: 0.9 })
      .returning();
    const regAg = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'buyer-agent-90@example.com',
        password: 'Password123!',
        display_name: 'BuyerAgent90',
      }),
    });
    await ctx.db.update(users).set({ role: 'agent' }).where(eq(users.id, regAg.data.user.id));
    await ctx.db.insert(agents).values({
      userId: regAg.data.user.id,
      tierId: tier90.id,
      slug: 'shop-90-nofalse',
      brandName: '9折分站',
      apiKey: 'ak-90-nofalse',
      status: 'active',
    });
    await ctx.jsonRequest(`/api/admin/members/${regAg.data.user.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 2000, reason: '代理充值' }),
    });
    const agHeaders = { Authorization: `Bearer ${regAg.data.token}` };

    // 商品 A：已售罄（sold=1, limit=1），支持 2 件 9 折阶梯价与会员价 85
    const [prodA] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'soldout-discount-a',
        title: '售罄折扣测试商品A',
        basePrice: 100,
        memberPrice: 85,
        tierPricingJson: JSON.stringify([{ min_qty: 2, discount_rate: 0.9 }]),
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    // 商品 B：已售罄（sold=1, limit=1），无会员价，仅 2 件 9 折阶梯价
    const [prodB] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'soldout-tier-b',
        title: '售罄阶梯测试商品B',
        basePrice: 100,
        tierPricingJson: JSON.stringify([{ min_qty: 2, discount_rate: 0.9 }]),
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    // 商品 C：已售罄（sold=1, limit=1），会员价 60 与秒杀价 60 完全等值
    const [prodC] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'soldout-equal-member-c',
        title: '售罄等值会员价商品C',
        basePrice: 100,
        memberPrice: 60,
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 1,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();

    await ctx.db.insert(productCards).values([
      { productId: prodA.id, specId: 'std', cardContent: 'PA-1', status: 'available' },
      { productId: prodA.id, specId: 'std', cardContent: 'PA-2', status: 'available' },
      { productId: prodB.id, specId: 'std', cardContent: 'PB-1', status: 'available' },
      { productId: prodB.id, specId: 'std', cardContent: 'PB-2', status: 'available' },
      { productId: prodC.id, specId: 'std', cardContent: 'PC-1', status: 'available' },
    ]);

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '演练' }),
    });

    // (a) 认证代理购买 prodB 1 件（代理折扣 0.9 -> unit_price = 90 < 100，若用 memberPrice 85 在 prodA 会更低，因此 prodB 专门测代理 90）
    const ordAgent = await ctx.jsonRequest<{ order: { order_no: string; unit_price: number } }>(
      '/api/orders',
      {
        method: 'POST',
        headers: agHeaders,
        body: JSON.stringify({
          product_id: prodB.id,
          spec_id: 'std',
          quantity: 1,
          contact_email: 'buyer-agent-90@example.com',
          payment_method: 'balance',
        }),
      }
    );
    expect(ordAgent.status).toBe(200);
    expect(ordAgent.data.order.unit_price).toBe(90);

    // (b) 普通买家购买 prodB 2 件（阶梯折 0.9 -> unit_price = 90 < 100）
    const ordTier = await ctx.jsonRequest<{ order: { order_no: string; unit_price: number } }>(
      '/api/orders',
      {
        method: 'POST',
        headers: buyerHeaders,
        body: JSON.stringify({
          product_id: prodB.id,
          spec_id: 'std',
          quantity: 2,
          contact_email: 'buyer-risk@example.com',
          payment_method: 'balance',
        }),
      }
    );
    expect(ordTier.status).toBe(200);
    expect(ordTier.data.order.unit_price).toBe(90);

    // (c) 普通买家购买 prodA 1 件（会员价 85 < 100）
    const ordMember = await ctx.jsonRequest<{ order: { order_no: string; unit_price: number } }>(
      '/api/orders',
      {
        method: 'POST',
        headers: buyerHeaders,
        body: JSON.stringify({
          product_id: prodA.id,
          spec_id: 'std',
          quantity: 1,
          contact_email: 'buyer-risk@example.com',
          payment_method: 'balance',
        }),
      }
    );
    expect(ordMember.status).toBe(200);
    expect(ordMember.data.order.unit_price).toBe(85);

    // (d) 普通买家购买 prodC 1 件（会员价 60 === 秒杀价 60）
    const ordEqual = await ctx.jsonRequest<{ order: { order_no: string; unit_price: number } }>(
      '/api/orders',
      {
        method: 'POST',
        headers: buyerHeaders,
        body: JSON.stringify({
          product_id: prodC.id,
          spec_id: 'std',
          quantity: 1,
          contact_email: 'buyer-risk@example.com',
          payment_method: 'balance',
        }),
      }
    );
    expect(ordEqual.status).toBe(200);
    expect(ordEqual.data.order.unit_price).toBe(60);

    for (const no of [
      ordAgent.data.order.order_no,
      ordTier.data.order.order_no,
      ordMember.data.order.order_no,
      ordEqual.data.order.order_no,
    ]) {
      expect(await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(no))).toBeUndefined();
      // 风控拦截时未分配卡密；a 需 1 张、b 需 2 张卡密，为 prodB 补充第 3 张卡密以保证两者均可正常放行
      if (no === ordAgent.data.order.order_no) {
        await ctx.db
          .insert(productCards)
          .values({ productId: prodB.id, specId: 'std', cardContent: 'PB-3', status: 'available' });
      }
      const approve = await ctx.jsonRequest<{ status: string }>(`/api/admin/orders/${no}/approve-risk`, {
        method: 'POST',
        headers: adminHeaders,
        body: JSON.stringify({}),
      });
      expect(approve.status).toBe(200);
      expect(approve.data.status).toBe('delivered');
    }

    const [pA] = await ctx.db.select().from(products).where(eq(products.id, prodA.id));
    const [pB] = await ctx.db.select().from(products).where(eq(products.id, prodB.id));
    const [pC] = await ctx.db.select().from(products).where(eq(products.id, prodC.id));
    expect(pA.flashSaleSold).toBe(1);
    expect(pB.flashSaleSold).toBe(1);
    expect(pC.flashSaleSold).toBe(1);
  });

  it('秒杀风控场景4：分站加价多规格秒杀风控单防超卖（unit_price 320 > 主站 spec.price 200 仍返回 409）', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [tier] = await ctx.db
      .insert(agentTiers)
      .values({ code: 't_markup', name: '标准代理', levelRank: 1, discountRate: 0.7 })
      .returning();
    const [ownerUser] = await ctx.db
      .insert(users)
      .values({ email: 'owner-mk@example.com', displayName: 'OwnerMK', passwordHash: 'x', role: 'agent' })
      .returning();
    const [mkAgent] = await ctx.db
      .insert(agents)
      .values({
        userId: ownerUser.id,
        tierId: tier.id,
        slug: 'mk-flash-shop',
        brandName: '加价分站',
        apiKey: 'ak-mk-flash',
        markupPercent: 100,
        status: 'active',
      })
      .returning();
    await ctx.db.insert(tenantDomains).values({
      agentId: mkAgent.id,
      hostname: 'shop.mk-flash.test',
      domainType: 'custom',
      isPrimary: 1,
      status: 'active',
      sslStatus: 'active',
    });

    const [multiProd] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'multi-spec-markup-flash',
        title: '多规格加价秒杀商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 80,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([
          { id: 'std', name: '标准版', price: 100 },
          { id: 'pro', name: '专业版', price: 200 },
        ]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      { productId: multiProd.id, specId: 'pro', cardContent: 'PRO-1', status: 'available' },
      { productId: multiProd.id, specId: 'pro', cardContent: 'PRO-2', status: 'available' },
    ]);

    // 分站注册买家并充值
    const subReg = await ctx.jsonRequest<{ token: string; user: { id: number } }>(
      'https://shop.mk-flash.test/api/auth/register',
      {
        method: 'POST',
        body: JSON.stringify({
          email: 'sub-buyer-mk@example.com',
          password: 'Password123!',
          display_name: 'SubBuyerMK',
        }),
      }
    );
    expect(subReg.status).toBe(200);
    await ctx.jsonRequest(`/api/admin/members/${subReg.data.user.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 1000, reason: '充值' }),
    });

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '演练' }),
    });

    const subHeld = await ctx.jsonRequest<{
      order: { order_no: string; status: string; unit_price: number };
    }>('https://shop.mk-flash.test/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${subReg.data.token}` },
      body: JSON.stringify({
        product_id: multiProd.id,
        spec_id: 'pro',
        quantity: 1,
        contact_email: 'sub-buyer-mk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(subHeld.status).toBe(200);
    expect(subHeld.data.order.status).toBe('risk_review');
    expect(subHeld.data.order.unit_price).toBe(320);
    expect(
      await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(subHeld.data.order.order_no))
    ).toBeTruthy();

    // 切回 normal 让主站买家抢光唯一名额
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '恢复' }),
    });
    const mainWin = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: multiProd.id,
        spec_id: 'pro',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(mainWin.status).toBe(200);

    // 审批分站加价秒杀风控单：必须返回 409 防超卖
    const approveSub = await ctx.jsonRequest(
      `/api/admin/orders/${subHeld.data.order.order_no}/approve-risk`,
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) }
    );
    expect(approveSub.status).toBe(409);
    const [prodAfter] = await ctx.db.select().from(products).where(eq(products.id, multiProd.id));
    expect(prodAfter.flashSaleSold).toBe(1);
    const remainCards = await ctx.db
      .select()
      .from(productCards)
      .where(eq(productCards.productId, multiProd.id));
    expect(remainCards.filter((c) => c.status === 'available')).toHaveLength(1);
  });

  it('秒杀风控场景5：无优惠规格（flashSalePrice >= spec.price）前后一致 409 拒放', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'no-discount-flash',
        title: '无优惠秒杀测试商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 120,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      { productId: prod.id, specId: 'std', cardContent: 'ND-1', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'ND-2', status: 'available' },
    ]);

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '演练' }),
    });
    const held = await ctx.jsonRequest<{ order: { order_no: string; unit_price: number } }>('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(held.status).toBe(200);
    expect(held.data.order.unit_price).toBe(100);
    expect(
      await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(held.data.order.order_no))
    ).toBeTruthy();

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '恢复' }),
    });
    const reg2 = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({ email: 'buyer-nd@example.com', password: 'Password123!', display_name: 'ND' }),
    });
    await ctx.jsonRequest(`/api/admin/members/${reg2.data.user.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 500, reason: '充值' }),
    });
    const win = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg2.data.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-nd@example.com',
        payment_method: 'balance',
      }),
    });
    expect(win.status).toBe(200);

    const approve = await ctx.jsonRequest(`/api/admin/orders/${held.data.order.order_no}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(approve.status).toBe(409);
  });

  it('秒杀风控场景6：事后补开历史时间窗口秒杀不误扣普通原价风控单', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'retro-flash-open',
        title: '事后补开秒杀测试商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: null,
        flashSaleLimit: 0,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db
      .insert(productCards)
      .values({ productId: prod.id, specId: 'std', cardContent: 'RETRO-CARD-1', status: 'available' });

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '演练' }),
    });
    const held = await ctx.jsonRequest<{ order: { order_no: string; unit_price: number } }>('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
      }),
    });
    expect(held.status).toBe(200);
    expect(held.data.order.unit_price).toBe(100);
    expect(
      await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(held.data.order.order_no))
    ).toBeUndefined();

    // 事后补开回溯至 2020 年的秒杀活动
    await ctx.db
      .update(products)
      .set({
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
      })
      .where(eq(products.id, prod.id));

    const approve = await ctx.jsonRequest<{ status: string; delivered_payload: string }>(
      `/api/admin/orders/${held.data.order.order_no}/approve-risk`,
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) }
    );
    expect(approve.status).toBe(200);
    expect(approve.data.status).toBe('delivered');
    expect(approve.data.delivered_payload).toBe('RETRO-CARD-1');
    const [prodAfter] = await ctx.db.select().from(products).where(eq(products.id, prod.id));
    expect(prodAfter.flashSaleSold).toBe(0);
  });

  it('秒杀风控场景7：全额推广金抵扣（promo_balance，无 balance 扣款 guard）即时秒杀风控单 409→扩容200', async () => {
    const [cat] = await ctx.db.select().from(categories).limit(1);
    const [prod] = await ctx.db
      .insert(products)
      .values({
        ownerAgentId: 0,
        categoryId: cat.id,
        slug: 'promo-flash-risk',
        title: '推广金秒杀风控测试商品',
        basePrice: 100,
        stockMode: 'cards',
        flashSalePrice: 60,
        flashSaleStartAt: '2020-01-01T00:00:00Z',
        flashSaleEndAt: '2099-01-01T00:00:00Z',
        flashSaleLimit: 1,
        flashSaleSold: 0,
        specsJson: JSON.stringify([{ id: 'std', name: '标准版', price: 100 }]),
        isActive: 1,
      })
      .returning();
    await ctx.db.insert(productCards).values([
      { productId: prod.id, specId: 'std', cardContent: 'PROMO-CARD-1', status: 'available' },
      { productId: prod.id, specId: 'std', cardContent: 'PROMO-CARD-2', status: 'available' },
    ]);

    // 给测试买家注入推广消费金 120
    await ctx.db.update(users).set({ promoBalance: 120 }).where(eq(users.id, buyerUserId));
    await ctx.db.insert(promoTransactions).values({
      userId: buyerUserId,
      type: 'reward',
      amount: 120,
      balanceAfter: 120,
      refNo: 'TEST-PROMO-SEED',
      note: '测试推广金夹具',
    });

    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'hold_delivery', reason: '演练' }),
    });

    const held = await ctx.jsonRequest<{
      order: {
        order_no: string;
        status: string;
        total_amount: number;
        promo_used_amount: number;
        payment_method: string;
      };
    }>('/api/orders', {
      method: 'POST',
      headers: buyerHeaders,
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-risk@example.com',
        payment_method: 'balance',
        use_promo_balance: true,
      }),
    });
    expect(held.status).toBe(200);
    expect(held.data.order.status).toBe('risk_review');
    expect(held.data.order.payment_method).toBe('promo_balance');
    expect(held.data.order.total_amount).toBe(0);
    expect(held.data.order.promo_used_amount).toBe(60);
    expect(
      await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(held.data.order.order_no))
    ).toBeTruthy();

    // 另一位正常买家抢光唯一名额
    await ctx.jsonRequest('/api/admin/risk/emergency', {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ emergency_mode: 'normal', reason: '恢复' }),
    });
    const reg2 = await ctx.jsonRequest<{ token: string; user: { id: number } }>('/api/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        email: 'buyer-promo2@example.com',
        password: 'Password123!',
        display_name: 'P2',
      }),
    });
    await ctx.jsonRequest(`/api/admin/members/${reg2.data.user.id}/adjust-balance`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({ amount: 500, reason: '充值' }),
    });
    const win = await ctx.jsonRequest('/api/orders', {
      method: 'POST',
      headers: { Authorization: `Bearer ${reg2.data.token}` },
      body: JSON.stringify({
        product_id: prod.id,
        spec_id: 'std',
        quantity: 1,
        contact_email: 'buyer-promo2@example.com',
        payment_method: 'balance',
      }),
    });
    expect(win.status).toBe(200);

    // 满额拒放 409 且保留标记
    const reject = await ctx.jsonRequest(`/api/admin/orders/${held.data.order.order_no}/approve-risk`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({}),
    });
    expect(reject.status).toBe(409);
    expect(
      await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(held.data.order.order_no))
    ).toBeTruthy();

    // 扩容后放行 200 且清理标记
    await ctx.db.update(products).set({ flashSaleLimit: 2 }).where(eq(products.id, prod.id));
    const ok = await ctx.jsonRequest<{ status: string; delivered_payload: string }>(
      `/api/admin/orders/${held.data.order.order_no}/approve-risk`,
      { method: 'POST', headers: adminHeaders, body: JSON.stringify({}) }
    );
    expect(ok.status).toBe(200);
    expect(ok.data.status).toBe('delivered');
    expect(ok.data.delivered_payload).toBe('PROMO-CARD-2');
    const [prodAfter] = await ctx.db.select().from(products).where(eq(products.id, prod.id));
    expect(prodAfter.flashSaleSold).toBe(2);
    expect(
      await readWalletEvent(ctx.db, balanceOrderRiskFlashSaleKey(held.data.order.order_no))
    ).toBeUndefined();
  });
});
