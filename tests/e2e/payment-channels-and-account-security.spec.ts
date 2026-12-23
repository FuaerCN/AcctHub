import { randomUUID } from 'node:crypto';
import type { APIRequestContext } from '@playwright/test';
import { expect, seededSession, test } from './browser-fixture';

type InboxMessage = { to: string; scene: string; text: string };

async function ensureMailConfig(request: APIRequestContext, adminToken: string) {
  const res = await request.put('/api/admin/mail-config', {
    headers: { Authorization: `Bearer ${adminToken}` },
    data: {
      enabled: true,
      auto_send_order: true,
      provider: 'custom_webhook',
      from_name: '渠道与安全测试商店',
      from_email: 'store@example.test',
      api_endpoint: process.env.ACCTHUB_E2E_MAIL_ENDPOINT,
    },
  });
  await expect(res).toBeOK();
}

async function waitForMail(request: APIRequestContext, email: string, scene: string) {
  const inbox = new URL('/inbox', process.env.ACCTHUB_E2E_INBOX);
  inbox.searchParams.set('to', email);
  let matched: InboxMessage | undefined;
  await expect
    .poll(
      async () => {
        const res = await request.get(inbox.href);
        expect(res.ok()).toBe(true);
        matched = ((await res.json()) as InboxMessage[]).find((entry) => entry.scene === scene);
        return Boolean(matched);
      },
      { timeout: 15_000 }
    )
    .toBe(true);
  if (!matched) throw new Error(`未在沙盒收件箱收到 ${scene} 邮件`);
  return matched;
}

test.describe('多渠道异步收银台、账号安全与 OAuth 绑定闭环', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem('accthub_popup_seen_1', '1'));
  });

  test('异步收银台切通道（Stripe / USDT TRC20 / Alipay F2F）与 risk_review 终态停止轮询', async ({
    page,
    request,
  }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };
    await ensureMailConfig(request, adminToken);

    const ovRes = await request.get('/api/admin/overview', { headers: adminHeaders });
    await expect(ovRes).toBeOK();
    const ovJson = (await ovRes.json()) as {
      payment_plugins: Array<{ id: string; enabled: number | boolean }>;
    };
    const pluginIds = ['stripe', 'alipay_f2f', 'usdt_trc20'] as const;
    const origPluginEnabled: Record<string, boolean> = {};
    for (const id of pluginIds) {
      const found = ovJson.payment_plugins.find((p) => p.id === id);
      origPluginEnabled[id] = Boolean(found?.enabled);
    }

    const riskOvRes = await request.get('/api/admin/risk/overview', { headers: adminHeaders });
    await expect(riskOvRes).toBeOK();
    const { config: origRiskCfg } = (await riskOvRes.json()) as { config: Record<string, unknown> };

    try {
      for (const id of pluginIds) {
        await expect(
          await request.put(`/api/admin/payment-plugins/${id}`, {
            headers: adminHeaders,
            data: { enabled: true },
          })
        ).toBeOK();
      }

      const catalog = await request.get('/api/storefront/products?category=all');
      await expect(catalog).toBeOK();
      const { items } = (await catalog.json()) as { items: Array<{ category_id: number }> };
      const prodRes = await request.post('/api/admin/products', {
        headers: adminHeaders,
        data: {
          category_id: items[0].category_id,
          slug: `m5-pay-${nonce}`,
          title: `M5收银台多渠道测试品-${nonce}`,
          base_price: 80,
          cost_price: 40,
          stock_mode: 'cards',
          delivery_type: 'auto',
          specs: [{ id: 'default', name: '标准版', price: 80, cost_price: 40 }],
        },
      });
      await expect(prodRes).toBeOK();
      const { id: prodId } = (await prodRes.json()) as { id: number };
      await expect(
        await request.post(`/api/admin/products/${prodId}/cards`, {
          headers: adminHeaders,
          data: {
            spec_id: 'default',
            lines: [1, 2, 3, 4, 5].map((n) => `PAY-CARD-${n}-${nonce}`).join('\n'),
          },
        })
      ).toBeOK();

      const buyerEmail = `pay_buyer_${nonce}@example.test`;
      await page.goto(`/item/${prodId}`);

      const cashier = page.getByRole('dialog', { name: '在线收银台' });

      // 1) Stripe 渠道收银台展示验证
      await page.getByLabel(/收货.*邮箱/).fill(buyerEmail);
      await page.getByRole('button', { name: /Stripe/ }).click();
      await page.getByRole('button', { name: /确认结算并签发凭证/ }).click();
      await expect(cashier).toBeVisible();
      await expect(cashier).toContainText('ASYNC CHECKOUT · STRIPE');
      await expect(cashier).toContainText(/\$\d+\.\d{2}\s+USD/);
      await expect(cashier.getByAltText('收款二维码', { exact: true })).toBeVisible();
      await cashier.getByRole('button', { name: '关闭收银台', exact: true }).click();
      await expect(cashier).toBeHidden();

      await page.getByRole('button', { name: '开始新结账', exact: true }).click();
      await page
        .getByRole('dialog', { name: '开始新结账' })
        .getByRole('button', { name: '开始新结账', exact: true })
        .click();

      // 2) USDT TRC20 渠道收银台展示验证
      await page.getByLabel(/收货.*邮箱/).fill(buyerEmail);
      await page.getByRole('button', { name: /USDT TRC20/ }).click();
      await page.getByRole('button', { name: /确认结算并签发凭证/ }).click();
      await expect(cashier).toBeVisible();
      await expect(cashier).toContainText('ASYNC CHECKOUT · USDT_TRC20');
      await expect(cashier).toContainText(/\d+\.\d{4}\s+USDT/);
      await expect(cashier).toContainText('TRC20 (TRON) 收款地址');
      await expect(cashier.getByRole('button', { name: '复制地址', exact: true })).toBeVisible();
      await expect(cashier.getByRole('button', { name: /复制精确金额 .* USDT/ })).toBeVisible();
      await cashier.getByRole('button', { name: '关闭收银台', exact: true }).click();
      await expect(cashier).toBeHidden();

      await page.getByRole('button', { name: '开始新结账', exact: true }).click();
      await page
        .getByRole('dialog', { name: '开始新结账' })
        .getByRole('button', { name: '开始新结账', exact: true })
        .click();

      // 3) 支付宝当面付渠道展示与沙盒回调完成
      await page.getByLabel(/收货.*邮箱/).fill(buyerEmail);
      await page.getByRole('button', { name: /支付宝官方当面付/ }).click();
      await page.getByRole('button', { name: /确认结算并签发凭证/ }).click();
      await expect(cashier).toBeVisible();
      await expect(cashier).toContainText('ASYNC CHECKOUT · ALIPAY_F2F');
      await cashier.getByRole('button', { name: '沙盒模拟付款回调', exact: true }).click();
      await expect(cashier).toBeHidden();

      // 4) risk_review 终态立即停止 3000ms 自动轮询验证（换用独立邮箱并放宽频次上限避免第 4 单触发 429）
      await expect(
        await request.put('/api/admin/risk/config', {
          headers: adminHeaders,
          data: {
            ...origRiskCfg,
            emergency_mode: 'normal',
            review_order_amount_threshold: 50,
            max_pending_orders_per_email_10m: 20,
            max_pending_orders_per_ip_10m: 20,
          },
        })
      ).toBeOK();

      await page.getByLabel(/收货.*邮箱/).fill(`pay_risk_${nonce}@example.test`);
      await page.getByRole('button', { name: /易支付/ }).click();
      await page.getByRole('button', { name: /确认结算并签发凭证/ }).click();
      await expect(cashier).toBeVisible();

      const pollTimes: number[] = [];
      const pollListener = (req: { method: () => string; url: () => string }) => {
        if (req.method() === 'GET' && /\/api\/payments\/intents\/PAY/.test(req.url())) {
          pollTimes.push(Date.now());
        }
      };
      page.on('request', pollListener);

      try {
        await cashier.getByRole('button', { name: '沙盒模拟付款回调', exact: true }).click();
        await expect(cashier.getByRole('heading', { name: '已付款，交付失败' })).toBeVisible();
        await expect(cashier).toContainText('付款已确认。请联系客服确认交付进度。');

        const settledAt = Date.now();
        await page.waitForTimeout(4000);
        const strayPolls = pollTimes.filter((t) => t > settledAt + 500);
        expect(strayPolls, 'risk_review 终态后仍检测到多余轮询请求').toEqual([]);
      } finally {
        page.off('request', pollListener);
      }
    } finally {
      const restoreTasks: Array<{ label: string; run: () => Promise<void> }> = [
        ...pluginIds.map((id) => ({
          label: `payment-plugin:${id}`,
          run: async () => {
            const res = await request.put(`/api/admin/payment-plugins/${id}`, {
              headers: adminHeaders,
              data: { enabled: origPluginEnabled[id] },
            });
            if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
          },
        })),
        {
          label: 'risk/config',
          run: async () => {
            const res = await request.put('/api/admin/risk/config', {
              headers: adminHeaders,
              data: origRiskCfg,
            });
            if (!res.ok()) throw new Error(`HTTP ${res.status()}`);
          },
        },
      ];
      const settled = await Promise.allSettled(restoreTasks.map((task) => task.run()));
      const failures = settled
        .map((result, idx) =>
          result.status === 'rejected'
            ? `${restoreTasks[idx].label}: ${result.reason instanceof Error ? result.reason.message : String(result.reason)}`
            : null
        )
        .filter((msg): msg is string => Boolean(msg));
      expect(failures, '状态还原存在失败项').toEqual([]);
    }
  });

  test('找回 / 重置密码全流程（发码 → 收件箱取码 → 重置 → 旧令牌吊销 → 新密码登录）', async ({
    page,
    request,
  }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    await ensureMailConfig(request, adminToken);

    const email = `reset_pwd_${nonce}@example.test`;
    const displayName = `改密测试员-${nonce}`;
    const oldPassword = 'OldPass#2026';
    const newPassword = 'NewPass#2026';

    const regRes = await request.post('/api/auth/register', {
      data: { email, password: oldPassword, display_name: displayName },
    });
    await expect(regRes).toBeOK();
    const { token: oldToken } = (await regRes.json()) as { token: string };

    await page.goto('/');
    await page.locator('header').getByRole('button', { name: '登录 / 注册', exact: true }).click();
    const modal = page.getByRole('dialog');
    await expect(modal).toBeVisible();

    await modal.getByRole('button', { name: '忘记密码？', exact: true }).click();
    await modal.locator('#auth-email').fill(email);
    await modal.getByRole('button', { name: '发送验证码', exact: true }).click();

    await expect(modal).toContainText('验证码已发送，请检查您的邮箱');
    await expect(modal.getByRole('button', { name: /\d+s 后重发/ })).toBeDisabled();

    const mail = await waitForMail(request, email, 'password_reset');
    const codeMatch = mail.text.match(/\b(\d{6})\b/);
    expect(codeMatch?.[1]).toBeTruthy();
    const resetCode = codeMatch?.[1] || '';

    await modal.locator('#auth-reset-code').fill(resetCode);
    await modal.locator('#auth-password').fill(newPassword);
    await modal.getByRole('button', { name: '确认重置密码', exact: true }).click();

    await expect(page.getByText('密码已重置，请使用新密码登录')).toBeVisible();
    await expect(modal.getByRole('button', { name: '立即登录', exact: true })).toBeVisible();

    // 验证旧 token 会话已被吊销
    const oldMeRes = await request.get('/api/auth/me', {
      headers: { Authorization: `Bearer ${oldToken}` },
    });
    await expect(oldMeRes).toBeOK();
    expect(((await oldMeRes.json()) as { user: unknown }).user).toBeNull();

    // 使用新密码登录成功并展示会员昵称
    await modal.locator('#auth-email').fill(email);
    await modal.locator('#auth-password').fill(newPassword);
    await modal.getByRole('button', { name: '立即登录', exact: true }).click();
    await expect(modal).toBeHidden();
    await expect(page.locator('header').getByRole('button', { name: new RegExp(displayName) })).toBeVisible();
  });

  test('OAuth 社交账号绑定 / 解绑全链路闭环（受控 GitHub 沙盒回调）', async ({ page, request }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };

    const origOAuthRes = await request.get('/api/admin/oauth/config', { headers: adminHeaders });
    await expect(origOAuthRes).toBeOK();
    const origOAuthJson = (await origOAuthRes.json()) as {
      callback_base_url: string;
      providers: Array<{ provider: string; enabled: boolean; client_id: string }>;
    };
    const origGithub = origOAuthJson.providers.find((p) => p.provider === 'github');

    await expect(
      await request.put('/api/admin/oauth/config', {
        headers: adminHeaders,
        data: {
          callback_base_url: '',
          providers: {
            github: {
              enabled: true,
              client_id: 'e2e-gh-client',
              client_secret: 'e2e-gh-secret',
              clear_secret: false,
            },
          },
        },
      })
    ).toBeOK();

    try {
      const email = `oauth_member_${nonce}@example.test`;
      const regRes = await request.post('/api/auth/register', {
        data: { email, password: 'OAuthPass#2026', display_name: `OAuth测试员-${nonce}` },
      });
      await expect(regRes).toBeOK();
      const { token } = (await regRes.json()) as { token: string };

      await page.goto('/');
      await page.evaluate((t) => localStorage.setItem('accthub_token', t), token);
      await page.goto('/account/security');

      const oauthCard = page
        .locator('div.paper-card')
        .filter({ has: page.getByRole('heading', { name: '第三方快捷登录绑定', exact: true }) });
      await expect(oauthCard).toContainText('GitHub 账号登录');
      await expect(oauthCard).toContainText('未绑定');

      // 拦截 GitHub 授权页导航，302 回传本地 callback 并保留真实后端签发的 state
      await page.route('https://github.com/login/oauth/authorize**', async (route) => {
        const authUrl = new URL(route.request().url());
        const redirectUri = authUrl.searchParams.get('redirect_uri') || '';
        const state = authUrl.searchParams.get('state') || '';
        const callbackUrl = new URL(redirectUri);
        callbackUrl.searchParams.set('code', 'e2e-gh-code');
        callbackUrl.searchParams.set('state', state);
        await route.fulfill({
          status: 302,
          headers: { Location: callbackUrl.toString() },
        });
      });

      const githubRow = oauthCard.locator('div.rounded-xl.border').filter({ hasText: 'GitHub 账号登录' });
      await githubRow.getByRole('button', { name: '去绑定', exact: true }).click();

      await page.waitForURL(/\/account\/security$/);
      await expect(oauthCard).toContainText('已绑定');
      await expect(oauthCard).toContainText('E2E GitHub');

      // 解除绑定并刷新验证持久化
      await githubRow.getByRole('button', { name: '解除绑定', exact: true }).click();
      const confirmDlg = page.getByRole('dialog');
      await expect(confirmDlg).toContainText('确定要解除该第三方登录方式的绑定吗？');
      await confirmDlg.getByRole('button', { name: '确认', exact: true }).click();

      await expect(oauthCard).toContainText('未绑定');
      await page.reload();
      await expect(oauthCard).toContainText('未绑定');
      await expect(oauthCard).not.toContainText('E2E GitHub');
    } finally {
      await request.put('/api/admin/oauth/config', {
        headers: adminHeaders,
        data: {
          callback_base_url: origOAuthJson.callback_base_url || '',
          providers: {
            github: {
              enabled: Boolean(origGithub?.enabled),
              client_id: origGithub?.client_id || '',
              clear_secret: !origGithub?.client_id,
            },
          },
        },
      });
    }
  });
});
