import { randomUUID } from 'node:crypto';
import type { APIRequestContext, Browser } from '@playwright/test';
import { expect, prepareIsolatedContext, seededSession, tenantOrigin, test } from './browser-fixture';

async function assertFinanceReconciliationGreen(request: APIRequestContext, adminToken: string) {
  const res = await request.get('/api/admin/finance/reconciliation?days=30', {
    headers: { Authorization: `Bearer ${adminToken}` },
  });
  await expect(res).toBeOK();
  const data = (await res.json()) as {
    integrity_checks: Array<{ key: string; passed: boolean }>;
  };
  expect(data.integrity_checks).toHaveLength(7);
  for (const check of data.integrity_checks) {
    expect(check.passed, `财务守恒巡检 ${check.key} 失败`).toBe(true);
  }
}

async function registerMemberWithBalance(
  request: APIRequestContext,
  adminToken: string,
  opts: { email: string; displayName: string; balance?: number; referralCode?: string }
) {
  const reg = await request.post('/api/auth/register', {
    data: {
      email: opts.email,
      password: 'MemberPass#2026',
      display_name: opts.displayName,
      ...(opts.referralCode ? { referral_code: opts.referralCode } : {}),
    },
  });
  await expect(reg).toBeOK();
  const regJson = (await reg.json()) as {
    token: string;
    user: { id: number; referral_code?: string };
  };
  if (opts.balance && opts.balance > 0) {
    const adj = await request.post(`/api/admin/members/${regJson.user.id}/adjust-balance`, {
      headers: { Authorization: `Bearer ${adminToken}` },
      data: { amount: opts.balance, reason: 'E2E 隔离测试注资' },
    });
    await expect(adj).toBeOK();
  }
  return {
    id: regJson.user.id,
    token: regJson.token,
    referralCode: regJson.user.referral_code || '',
  };
}

async function createIsolatedProduct(
  request: APIRequestContext,
  adminToken: string,
  opts: { slug: string; title: string; price: number; costPrice: number; cardLines: string }
) {
  const headers = { Authorization: `Bearer ${adminToken}` };
  const catalog = await request.get('/api/storefront/products?category=all');
  await expect(catalog).toBeOK();
  const { items } = (await catalog.json()) as { items: Array<{ category_id: number }> };
  expect(items[0]?.category_id).toBeGreaterThan(0);

  const created = await request.post('/api/admin/products', {
    headers,
    data: {
      category_id: items[0].category_id,
      slug: opts.slug,
      title: opts.title,
      base_price: opts.price,
      cost_price: opts.costPrice,
      stock_mode: 'cards',
      delivery_type: 'auto',
      specs: [{ id: 'default', name: '标准规格', price: opts.price, cost_price: opts.costPrice }],
    },
  });
  await expect(created).toBeOK();
  const { id } = (await created.json()) as { id: number };

  const cards = await request.post(`/api/admin/products/${id}/cards`, {
    headers,
    data: { spec_id: 'default', lines: opts.cardLines },
  });
  await expect(cards).toBeOK();
  return id;
}

async function placeTenantOrderInBrowser(
  browser: Browser,
  mainRequest: APIRequestContext,
  slug: string,
  opts: {
    buyerEmail: string;
    productId: number;
    paymentMethod: 'balance' | 'epay';
    creditBalance?: number;
    adminToken: string;
  }
) {
  const origin = tenantOrigin(slug);
  const ctx = await browser.newContext({ baseURL: origin, locale: 'zh-CN' });
  const assertClean = await prepareIsolatedContext(ctx);
  try {
    const p = await ctx.newPage();
    await p.addInitScript(() => sessionStorage.setItem('accthub_popup_seen_1', '1'));
    await p.goto('/');
    const result = await p.evaluate(
      async ({ buyerEmail }) => {
        const reg = await fetch('/api/auth/register', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: buyerEmail,
            password: 'TenantBuyer#2026',
            display_name: '分站隔离买家',
          }),
        });
        if (!reg.ok) throw new Error(`分站注册失败 (${reg.status})`);
        const regJson = (await reg.json()) as { token: string; user: { id: number } };
        return { token: regJson.token, userId: regJson.user.id };
      },
      { buyerEmail: opts.buyerEmail }
    );

    if (opts.creditBalance && opts.creditBalance > 0) {
      const adj = await mainRequest.post(`/api/admin/members/${result.userId}/adjust-balance`, {
        headers: { Authorization: `Bearer ${opts.adminToken}` },
        data: { amount: opts.creditBalance, reason: 'E2E 分站买家注资' },
      });
      await expect(adj).toBeOK();
    }

    const orderJson = await p.evaluate(
      async ({ token, buyerEmail, productId, paymentMethod }) => {
        const res = await fetch('/api/orders', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            product_id: productId,
            spec_id: 'default',
            quantity: 1,
            contact_email: buyerEmail,
            payment_method: paymentMethod,
          }),
        });
        const body = await res.json();
        if (!res.ok) throw new Error(`分站下单失败 (${res.status}): ${JSON.stringify(body)}`);
        return body as {
          order: { order_no: string; public_order_no?: string; total_amount?: number; status: string };
          payment_intent?: { intent_no: string; provider: string };
        };
      },
      {
        token: result.token,
        buyerEmail: opts.buyerEmail,
        productId: opts.productId,
        paymentMethod: opts.paymentMethod,
      }
    );

    if (opts.paymentMethod === 'epay' && orderJson.payment_intent?.intent_no) {
      const sim = await mainRequest.post('/api/payments/sandbox/simulate-pay', {
        data: { intent_no: orderJson.payment_intent.intent_no },
      });
      await expect(sim).toBeOK();
    }
    assertClean();
    return orderJson;
  } finally {
    await ctx.close();
  }
}

test.describe('总控后台核心运营闭环', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem('accthub_popup_seen_1', '1'));
  });

  test('订单退款全流程：钱包+推广金全额退回、epay 原路人工核对退款、分润追缴与产生欠款', async ({
    browser,
    page,
    request,
  }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };

    const bootstrapRes = await request.get('/api/storefront/bootstrap');
    await expect(bootstrapRes).toBeOK();
    const bootstrapJson = (await bootstrapRes.json()) as { settings: Record<string, string> };
    const origAffSettings = {
      affiliate_enabled: bootstrapJson.settings.affiliate_enabled ?? '1',
      affiliate_rate: bootstrapJson.settings.affiliate_rate ?? '0.05',
      affiliate_min_order: bootstrapJson.settings.affiliate_min_order ?? '1',
      affiliate_max_reward: bootstrapJson.settings.affiliate_max_reward ?? '0',
    };

    await expect(
      await request.put('/api/admin/settings', {
        headers: adminHeaders,
        data: {
          affiliate_enabled: '1',
          affiliate_rate: '0.05',
          affiliate_min_order: '1',
          affiliate_max_reward: '0',
        },
      })
    ).toBeOK();

    try {
      const cardLines = [
        `REFUND-C1-${nonce}`,
        `REFUND-C2-${nonce}`,
        `REFUND-C3-${nonce}`,
        `REFUND-C4-${nonce}`,
      ].join('\n');
      const prodId = await createIsolatedProduct(request, adminToken, {
        slug: `m5-refund-${nonce}`,
        title: `M5退款闭环商品-${nonce}`,
        price: 100,
        costPrice: 50,
        cardLines,
      });

      const memberA = await registerMemberWithBalance(request, adminToken, {
        email: `m5_ref_a_${nonce}@example.test`,
        displayName: `退款测试甲-${nonce}`,
        balance: 150,
      });
      const memberB = await registerMemberWithBalance(request, adminToken, {
        email: `m5_ref_b_${nonce}@example.test`,
        displayName: `退款测试乙-${nonce}`,
        balance: 150,
        referralCode: memberA.referralCode,
      });

      // 会员 B 下单触发推广返利，使会员 A 获得 5 元推广金
      const orderBRes = await request.post('/api/orders', {
        headers: { Authorization: `Bearer ${memberB.token}` },
        data: {
          product_id: prodId,
          spec_id: 'default',
          quantity: 1,
          contact_email: `m5_ref_b_${nonce}@example.test`,
          payment_method: 'balance',
        },
      });
      await expect(orderBRes).toBeOK();

      const affBefore = await request.get('/api/account/affiliate', {
        headers: { Authorization: `Bearer ${memberA.token}` },
      });
      await expect(affBefore).toBeOK();
      expect(((await affBefore.json()) as { promo_balance: number }).promo_balance).toBe(5);

      // 会员 A 使用余额 + 推广金混合下单
      const orderARes = await request.post('/api/orders', {
        headers: { Authorization: `Bearer ${memberA.token}` },
        data: {
          product_id: prodId,
          spec_id: 'default',
          quantity: 1,
          contact_email: `m5_ref_a_${nonce}@example.test`,
          payment_method: 'balance',
          use_promo_balance: true,
        },
      });
      await expect(orderARes).toBeOK();
      const orderAJson = (await orderARes.json()) as {
        order: {
          order_no: string;
          public_order_no?: string;
          promo_used_amount: number;
          total_amount: number;
        };
      };
      expect(orderAJson.order.promo_used_amount).toBe(5);
      const orderANo = orderAJson.order.order_no;
      const orderAPublicNo = orderAJson.order.public_order_no || orderANo;

      // 开通独立测试代理 C 并在其分站下单产生分润，随后清光代理 C 余额
      const agentC = await registerMemberWithBalance(request, adminToken, {
        email: `m5_agent_c_${nonce}@example.test`,
        displayName: `退款测试代理C-${nonce}`,
        balance: 150,
      });
      const slugC = `m5refc${nonce}`.toLowerCase();
      const openAgentC = await request.post('/api/agent/recharge', {
        headers: { Authorization: `Bearer ${agentC.token}` },
        data: {
          target_tier_code: 'bronze',
          payment_method: 'balance',
          desired_slug: slugC,
          desired_brand_name: `退款测试分站C-${nonce}`,
        },
      });
      await expect(openAgentC).toBeOK();

      const tenantOrder = await placeTenantOrderInBrowser(browser, request, slugC, {
        buyerEmail: `tenant_buyer_c_${nonce}@example.test`,
        productId: prodId,
        paymentMethod: 'epay',
        adminToken,
      });
      const tenantOrderNo = tenantOrder.order.order_no;
      const tenantPublicOrderNo = tenantOrder.order.public_order_no || tenantOrderNo;
      const tenantOrderAmount = String(tenantOrder.order.total_amount ?? 112);
      const tenantIntentNo = tenantOrder.payment_intent?.intent_no || '';
      expect(tenantIntentNo).toBeTruthy();

      // 读取代理 C 当前余额并清零，保证后续退款追缴产生 receivable_amount > 0
      const agentCMeRes = await request.get('/api/agent/me', {
        headers: { Authorization: `Bearer ${agentC.token}` },
      });
      await expect(agentCMeRes).toBeOK();
      const agentCBal = ((await agentCMeRes.json()) as { balance: number }).balance;
      if (agentCBal > 0) {
        await expect(
          await request.post(`/api/admin/members/${agentC.id}/adjust-balance`, {
            headers: adminHeaders,
            data: { amount: -agentCBal, reason: 'E2E 模拟提空余额以触发退款欠款' },
          })
        ).toBeOK();
      }

      // 主站再下一笔 epay 沙盒单（第 4 张卡密）供人工核对流验证
      const mainEpayRes = await request.post('/api/orders', {
        headers: { Authorization: `Bearer ${memberB.token}` },
        data: {
          product_id: prodId,
          spec_id: 'default',
          quantity: 1,
          contact_email: `m5_ref_b_${nonce}@example.test`,
          payment_method: 'epay',
        },
      });
      await expect(mainEpayRes).toBeOK();
      const mainEpayJson = (await mainEpayRes.json()) as {
        order: { order_no: string; public_order_no?: string };
        payment_intent: { intent_no: string };
      };
      const mainEpayOrderNo = mainEpayJson.order.order_no;
      const mainEpayPublicNo = mainEpayJson.order.public_order_no || mainEpayOrderNo;
      await expect(
        await request.post('/api/payments/sandbox/simulate-pay', {
          data: { intent_no: mainEpayJson.payment_intent.intent_no },
        })
      ).toBeOK();

      // 登录总控后台 /admin，通过 UI 完成 3 笔退款（钱包+推广金、主站 epay 人工核对、分站 epay 追缴欠款）
      await page.goto('/');
      await page.evaluate((t) => localStorage.setItem('accthub_token', t), adminToken);
      await page.goto('/admin');
      await page
        .locator('aside')
        .getByRole('button', { name: /订单流水/ })
        .first()
        .click();
      await expect(
        page.locator('main').getByRole('heading', { name: '全站订单流水', exact: true })
      ).toBeVisible();

      const searchAndOpenRefund = async (targetOrderNo: string, targetPublicOrderNo: string) => {
        await page.getByPlaceholder(/搜索单号/).fill(targetOrderNo);
        await page.getByRole('button', { name: '检索', exact: true }).click();
        const row = page.locator('tbody tr').filter({ hasText: targetPublicOrderNo });
        await expect(row).toHaveCount(1);
        await row.getByRole('button', { name: '退款处理', exact: true }).click();
        const panel = page.locator('section').filter({ hasText: `订单 ${targetOrderNo} 的退款` });
        await expect(panel).toBeVisible();
        await panel.getByRole('button', { name: '发起退款', exact: true }).click();
        const confirmDlg = page.getByRole('dialog');
        await expect(confirmDlg).toContainText('退款完成后，原卡密将隔离。');
        await confirmDlg.getByRole('button', { name: '发起退款', exact: true }).click();
        return { row, panel };
      };

      // 分支 A：会员 A 钱包 + 推广金订单退款
      const branchA = await searchAndOpenRefund(orderANo, orderAPublicNo);
      // 钱包 + 推广金退款成功后抽屉自动关闭并刷新订单列表
      await expect(branchA.panel).toHaveCount(0);
      await expect(branchA.row).toContainText('已完结');

      // 校验会员 A 余额 (沙盒注册赠金 50 + 注资 150 = 200) 全额退回；此时 memberB 第 2 单 (epay) 已触发第 2 笔 ¥5 返利，故推广金为 10
      const memAMeRes = await request.get('/api/auth/me', {
        headers: { Authorization: `Bearer ${memberA.token}` },
      });
      expect(((await memAMeRes.json()) as { user: { balance: number } }).user.balance).toBe(200);
      const affAfter = await request.get('/api/account/affiliate', {
        headers: { Authorization: `Bearer ${memberA.token}` },
      });
      expect(((await affAfter.json()) as { promo_balance: number }).promo_balance).toBe(10);
      const prodCheck = await request.get(`/api/storefront/products/${prodId}`);
      expect(
        ((await prodCheck.json()) as { product: { available_stock: number } }).product.available_stock
      ).toBe(0);

      // 分支 B1：主站 epay 人工核对退款（并连带追缴 memberB 第 2 单给会员 A 带来的 ¥5 返利 -> 推广金回落为 5）
      const branchB1 = await searchAndOpenRefund(mainEpayOrderNo, mainEpayPublicNo);
      await expect(branchB1.panel).toContainText('等待人工核对');
      await expect(branchB1.panel).toContainText(
        `金额 100 CNY · 原交易 SBX-MOCK-${mainEpayJson.payment_intent.intent_no}`
      );
      await branchB1.panel
        .getByLabel('凭据上的原交易')
        .fill(`SBX-MOCK-${mainEpayJson.payment_intent.intent_no}`);
      await branchB1.panel.getByLabel('退款金额').fill('100');
      await branchB1.panel.getByLabel('币种').fill('CNY');
      await branchB1.panel.getByLabel('唯一退款凭据号').fill(`REF-EPAY-MAIN-${nonce}`);
      await branchB1.panel.getByRole('button', { name: '核对并确认退款', exact: true }).click();
      // 原渠道人工核对退款成功后抽屉自动关闭并刷新订单列表
      await expect(branchB1.panel).toHaveCount(0);

      const affAfterB1 = await request.get('/api/account/affiliate', {
        headers: { Authorization: `Bearer ${memberA.token}` },
      });
      expect(((await affAfterB1.json()) as { promo_balance: number }).promo_balance).toBe(5);

      // 分支 B2：分站 epay 订单人工核对退款 -> 追缴代理 C 分润并生成 receivable_amount > 0
      const branchB2 = await searchAndOpenRefund(tenantOrderNo, tenantPublicOrderNo);
      await expect(branchB2.panel).toContainText('等待人工核对');
      await branchB2.panel.getByLabel('凭据上的原交易').fill(`SBX-MOCK-${tenantIntentNo}`);
      await branchB2.panel.getByLabel('退款金额').fill(tenantOrderAmount);
      await branchB2.panel.getByLabel('币种').fill('CNY');
      await branchB2.panel.getByLabel('唯一退款凭据号').fill(`REF-EPAY-TENANT-${nonce}`);
      await branchB2.panel.getByRole('button', { name: '核对并确认退款', exact: true }).click();
      await expect(branchB2.panel).toHaveCount(0);

      const agentCAfter = await request.get('/api/agent/me', {
        headers: { Authorization: `Bearer ${agentC.token}` },
      });
      await expect(agentCAfter).toBeOK();
      expect(((await agentCAfter.json()) as { receivable_amount: number }).receivable_amount).toBeGreaterThan(
        0
      );

      await assertFinanceReconciliationGreen(request, adminToken);
    } finally {
      await request.put('/api/admin/settings', {
        headers: adminHeaders,
        data: origAffSettings,
      });
    }
  });

  test('代理提现审批全流程：欠款自动核销展示、冻结后新增欠款打款核销与驳回退回', async ({
    browser,
    page,
    request,
  }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };

    const adminOvRes = await request.get('/api/admin/overview', { headers: adminHeaders });
    await expect(adminOvRes).toBeOK();
    const adminOvJson = (await adminOvRes.json()) as {
      saas_config?: { agent_withdrawal_fee_pct?: number };
    };
    const origWdFeePct = Number(adminOvJson.saas_config?.agent_withdrawal_fee_pct ?? 0);

    await expect(
      await request.put('/api/admin/saas-config', {
        headers: adminHeaders,
        data: { agent_withdrawal_fee_pct: 0 },
      })
    ).toBeOK();

    try {
      const prodId = await createIsolatedProduct(request, adminToken, {
        slug: `m5-wd-${nonce}`,
        title: `M5提现核销测试品-${nonce}`,
        price: 100,
        costPrice: 50,
        cardLines: `WD-C1-${nonce}\nWD-C2-${nonce}`,
      });

      const agentP = await registerMemberWithBalance(request, adminToken, {
        email: `m5_agent_p_${nonce}@example.test`,
        displayName: `提现测试代理P-${nonce}`,
        balance: 200,
      });
      const slugP = `m5wdp${nonce}`.toLowerCase();
      await expect(
        await request.post('/api/agent/recharge', {
          headers: { Authorization: `Bearer ${agentP.token}` },
          data: {
            target_tier_code: 'bronze',
            payment_method: 'balance',
            desired_slug: slugP,
            desired_brand_name: `提现测试分站P-${nonce}`,
          },
        })
      ).toBeOK();

      // 在代理 P 分站下 2 笔余额订单（默认零售加价 12% 售 ¥112 − V1 9折底价 ¥90 = 每笔贡献 ¥22 分润）
      const ord1 = await placeTenantOrderInBrowser(browser, request, slugP, {
        buyerEmail: `wd_buyer1_${nonce}@example.test`,
        productId: prodId,
        paymentMethod: 'balance',
        creditBalance: 120,
        adminToken,
      });
      const ord2 = await placeTenantOrderInBrowser(browser, request, slugP, {
        buyerEmail: `wd_buyer2_${nonce}@example.test`,
        productId: prodId,
        paymentMethod: 'balance',
        creditBalance: 120,
        adminToken,
      });

      // 清零代理 P 余额并退掉 ord1 -> 产生 ¥22 欠款
      const pMe1 = await request.get('/api/agent/me', {
        headers: { Authorization: `Bearer ${agentP.token}` },
      });
      const pBal1 = ((await pMe1.json()) as { balance: number }).balance;
      if (pBal1 > 0) {
        await expect(
          await request.post(`/api/admin/members/${agentP.id}/adjust-balance`, {
            headers: adminHeaders,
            data: { amount: -pBal1, reason: 'E2E 清零余额触发首笔欠款' },
          })
        ).toBeOK();
      }
      await expect(
        await request.post(`/api/admin/orders/${ord1.order.order_no}/refund`, {
          headers: adminHeaders,
          data: {},
        })
      ).toBeOK();

      // 为代理 P 注入 ¥150（可提 ¥150 > 欠款 ¥22 + 60）
      await expect(
        await request.post(`/api/admin/members/${agentP.id}/adjust-balance`, {
          headers: adminHeaders,
          data: { amount: 150, reason: 'E2E 提现核销测试注资' },
        })
      ).toBeOK();

      // 步骤 1：在代理 P 分站独立域名上下文进入 /agent 验证欠款提示并提交第 1 笔 ¥30 提现
      const agentCtx = await browser.newContext({ baseURL: tenantOrigin(slugP), locale: 'zh-CN' });
      const assertAgentClean = await prepareIsolatedContext(agentCtx);
      try {
        const agentPage = await agentCtx.newPage();
        await agentPage.addInitScript(() => sessionStorage.setItem('accthub_popup_seen_1', '1'));
        await agentPage.goto('/');
        await agentPage.evaluate((t) => localStorage.setItem('accthub_token', t), agentP.token);
        await agentPage.goto('/agent');
        await expect(agentPage.getByText('待核销欠款 ¥22.00（净可提 ¥128.00）')).toBeVisible({
          timeout: 15000,
        });
        await expect(agentPage.locator('[role="status"]')).toContainText(
          '当前存在 ¥22.00 历史退款分润欠款，提现时将优先从钱包自动核销，实际最大可提现 ¥128.00。'
        );

        const wdForm = agentPage.locator('form').filter({ hasText: '申请收益提现' });
        await wdForm.locator('input[type="number"]').fill('30');
        await wdForm.locator('select').selectOption('alipay');
        await wdForm.getByPlaceholder('填写支付宝账号或微信号').fill(`wd-e2e-1-${nonce}@example.test`);
        await wdForm.getByRole('button', { name: /提交提现申请/ }).click();
        await expect(
          agentPage.getByText('已核销 ¥22.00 欠款并提交 ¥30.00 提现申请，当前待审核。')
        ).toBeVisible();

        const pMeAfterFirstWd = await request.get('/api/agent/me', {
          headers: { Authorization: `Bearer ${agentP.token}` },
        });
        const pMeAfterFirstJson = (await pMeAfterFirstWd.json()) as {
          balance: number;
          receivable_amount: number;
        };
        expect(pMeAfterFirstJson.receivable_amount).toBe(0);
        expect(pMeAfterFirstJson.balance).toBe(98);

        // 步骤 2：在分站域再提交第 2 笔 ¥30 提现（处于 pending 冻结），清空余额后退掉 ord2 新增 ¥22 欠款
        const wd2Json = await agentPage.evaluate(
          async ({ token, acc }) => {
            const res = await fetch('/api/agent/withdrawals', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({
                amount: 30,
                channel: 'alipay',
                account_info: acc,
                account_name: '冻结后新增欠款验证',
              }),
            });
            const body = await res.json();
            if (!res.ok) throw new Error(`分站提交提现失败 (${res.status}): ${JSON.stringify(body)}`);
            return body as { id: number; balance: number };
          },
          { token: agentP.token, acc: `wd-e2e-2-${nonce}@example.test` }
        );
        if (wd2Json.balance > 0) {
          await expect(
            await request.post(`/api/admin/members/${agentP.id}/adjust-balance`, {
              headers: adminHeaders,
              data: { amount: -wd2Json.balance, reason: 'E2E 清零余款触发冻结后新欠款' },
            })
          ).toBeOK();
        }
        await expect(
          await request.post(`/api/admin/orders/${ord2.order.order_no}/refund`, {
            headers: adminHeaders,
            data: {},
          })
        ).toBeOK();

        // 步骤 3：总控后台「确认打款」第 2 笔提现并验证 net_amount === 8（30 - 22）且欠款清零
        await page.goto('/');
        await page.evaluate((t) => localStorage.setItem('accthub_token', t), adminToken);
        await page.goto('/admin');
        await page
          .locator('aside')
          .getByRole('button', { name: /代理分站/ })
          .first()
          .click();
        await page.getByRole('tab', { name: /提现审核/ }).click();

        const wd2Row = page.locator('tbody tr').filter({ hasText: `wd-e2e-2-${nonce}@example.test` });
        await expect(wd2Row).toHaveCount(1);
        await wd2Row.getByRole('button', { name: '确认打款', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '确认已打款', exact: true }).click();
        await expect(page.getByText('已标记为打款完成')).toBeVisible();
        await expect(wd2Row).toContainText('已打款');

        const pWdListJson = await agentPage.evaluate(async (token) => {
          const res = await fetch('/api/agent/withdrawals', {
            headers: { Authorization: `Bearer ${token}` },
          });
          const body = await res.json();
          if (!res.ok) throw new Error(`查询分站提现列表失败 (${res.status}): ${JSON.stringify(body)}`);
          return body as {
            receivable_amount: number;
            withdrawals: Array<{ id: number; net_amount?: number; status: string }>;
          };
        }, agentP.token);
        expect(pWdListJson.receivable_amount).toBe(0);
        const settledWd2 = pWdListJson.withdrawals.find((w) => w.id === wd2Json.id);
        expect(settledWd2?.status).toBe('paid');
        expect(settledWd2?.net_amount).toBe(8);

        // 补充第 3 笔提现并由管理员在 UI 执行「驳回退回」，验证全额退回代理余额
        await expect(
          await request.post(`/api/admin/members/${agentP.id}/adjust-balance`, {
            headers: adminHeaders,
            data: { amount: 50, reason: 'E2E 驳回退回测试注资' },
          })
        ).toBeOK();
        await agentPage.evaluate(
          async ({ token, acc }) => {
            const res = await fetch('/api/agent/withdrawals', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
              body: JSON.stringify({
                amount: 25,
                channel: 'alipay',
                account_info: acc,
                account_name: '驳回退回测试',
              }),
            });
            const body = await res.json();
            if (!res.ok) throw new Error(`第3笔分站提现失败 (${res.status}): ${JSON.stringify(body)}`);
          },
          { token: agentP.token, acc: `wd-e2e-3-${nonce}@example.test` }
        );

        await page.reload();
        await page
          .locator('aside')
          .getByRole('button', { name: /代理分站/ })
          .first()
          .click();
        await page.getByRole('tab', { name: /提现审核/ }).click();
        const wd3Row = page.locator('tbody tr').filter({ hasText: `wd-e2e-3-${nonce}@example.test` });
        await expect(wd3Row).toHaveCount(1);
        await wd3Row.getByRole('button', { name: '驳回退回', exact: true }).click();
        await page.getByRole('dialog').getByRole('button', { name: '确认驳回退回', exact: true }).click();
        await expect(page.getByText('已驳回并将金额自动退回代理余额')).toBeVisible();
        await expect(wd3Row).toContainText('已驳回退回');

        const pMeFinal = await request.get('/api/agent/me', {
          headers: { Authorization: `Bearer ${agentP.token}` },
        });
        expect(((await pMeFinal.json()) as { balance: number }).balance).toBe(50);

        await assertFinanceReconciliationGreen(request, adminToken);
        assertAgentClean();
      } finally {
        await agentCtx.close();
      }
    } finally {
      await request.put('/api/admin/saas-config', {
        headers: adminHeaders,
        data: { agent_withdrawal_fee_pct: origWdFeePct },
      });
    }
  });

  test('风控订单审核放行（approve-risk）闭环', async ({ page, request }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };

    const riskOvRes = await request.get('/api/admin/risk/overview', { headers: adminHeaders });
    await expect(riskOvRes).toBeOK();
    const { config: origRiskCfg } = (await riskOvRes.json()) as {
      config: Record<string, unknown>;
    };

    await expect(
      await request.put('/api/admin/risk/config', {
        headers: adminHeaders,
        data: {
          ...origRiskCfg,
          emergency_mode: 'normal',
          review_order_amount_threshold: 50,
        },
      })
    ).toBeOK();

    try {
      const riskCard = `RISK-CARD-${nonce}`;
      const prodId = await createIsolatedProduct(request, adminToken, {
        slug: `m5-risk-${nonce}`,
        title: `M5风控审核测试品-${nonce}`,
        price: 80,
        costPrice: 40,
        cardLines: riskCard,
      });

      const buyer = await registerMemberWithBalance(request, adminToken, {
        email: `m5_risk_buyer_${nonce}@example.test`,
        displayName: `风控测试买家-${nonce}`,
        balance: 200,
      });

      // 会员在商品详情页使用余额下单（¥80 > 阈值 ¥50），触发风控转人工审核
      await page.goto('/');
      await page.evaluate((t) => localStorage.setItem('accthub_token', t), buyer.token);
      await page.goto(`/item/${prodId}`);
      await page.getByRole('button', { name: /站内钱包余额支付/ }).click();
      const orderRespPromise = page.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/orders' && res.request().method() === 'POST'
      );
      await page.getByRole('button', { name: /确认结算并签发凭证/ }).click();
      const orderResp = await orderRespPromise;
      expect(orderResp.ok()).toBe(true);
      const created = (await orderResp.json()) as {
        order: { order_no: string; public_order_no: string; status: string };
      };
      expect(created.order.status).toBe('risk_review');
      await expect(page.getByText(riskCard)).toHaveCount(0);

      // 管理员进入 /admin 筛选「风控待审」并执行一键放行发卡
      await page.evaluate((t) => localStorage.setItem('accthub_token', t), adminToken);
      await page.goto('/admin');
      await page
        .locator('aside')
        .getByRole('button', { name: /订单流水/ })
        .first()
        .click();

      const statusSelect = page
        .locator('main select')
        .filter({ has: page.getByRole('option', { name: '风控待审' }) });
      await statusSelect.selectOption('risk_review');
      const row = page.locator('tbody tr').filter({ hasText: created.order.public_order_no });
      await expect(row).toHaveCount(1);
      await row.getByRole('button', { name: '详情 / 处理', exact: true }).click();

      await expect(page.getByText('风控拦截原因')).toBeVisible();
      const approveBtn = page.getByRole('button', { name: '风控审核通过并立即发卡', exact: true });
      await expect(approveBtn).toBeVisible();
      await approveBtn.click();

      await expect(page.getByText(/已放行风控订单，当前状态：delivered/)).toBeVisible();
      await expect(page.locator('pre').filter({ hasText: riskCard })).toBeVisible();
      await page.getByRole('button', { name: '关闭', exact: true }).click();

      await assertFinanceReconciliationGreen(request, adminToken);
    } finally {
      await request.put('/api/admin/risk/config', {
        headers: adminHeaders,
        data: origRiskCfg,
      });
    }
  });
});
