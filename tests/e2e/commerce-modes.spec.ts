import { randomUUID } from 'node:crypto';
import type { APIRequestContext, Page } from '@playwright/test';
import { expect, prepareIsolatedContext, seededSession, test } from './browser-fixture';

async function ensureMailDeliveryEnabled(request: APIRequestContext, adminToken: string) {
  const res = await request.put('/api/admin/mail-config', {
    headers: { Authorization: `Bearer ${adminToken}` },
    data: {
      enabled: true,
      auto_send_order: true,
      provider: 'custom_webhook',
      from_name: '商业形态测试商店',
      from_email: 'store@example.test',
      api_endpoint: process.env.ACCTHUB_E2E_MAIL_ENDPOINT,
    },
  });
  await expect(res).toBeOK();
}

async function getDefaultCategoryId(request: APIRequestContext) {
  const catalog = await request.get('/api/storefront/products?category=all');
  await expect(catalog).toBeOK();
  const { items } = (await catalog.json()) as { items: Array<{ category_id: number }> };
  expect(items[0]?.category_id).toBeGreaterThan(0);
  return items[0].category_id;
}

async function createMemberWithBalance(
  request: APIRequestContext,
  adminToken: string,
  email: string,
  displayName: string,
  balance: number
) {
  const reg = await request.post('/api/auth/register', {
    data: { email, password: 'CommercePass#2026', display_name: displayName },
  });
  await expect(reg).toBeOK();
  const { token, user } = (await reg.json()) as { token: string; user: { id: number } };
  const adj = await request.post(`/api/admin/members/${user.id}/adjust-balance`, {
    headers: { Authorization: `Bearer ${adminToken}` },
    data: { amount: balance, reason: 'E2E 商业形态测试注资' },
  });
  await expect(adj).toBeOK();
  return { id: user.id, token };
}

async function lookupOrderOnOrdersPage(page: Page, publicOrderNo: string) {
  await page.goto('/orders');
  await page.getByPlaceholder(/输入完整查单号/).fill(publicOrderNo);
  const lookupResp = page.waitForResponse(
    (res) => new URL(res.url()).pathname === '/api/orders/lookup' && res.request().method() === 'POST'
  );
  await page.getByRole('button', { name: '查询凭证', exact: true }).click();
  expect((await lookupResp).ok()).toBe(true);
}

test.describe('前台 4 大核心商业形态端到端闭环', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => sessionStorage.setItem('accthub_popup_seen_1', '1'));
  });

  test('拼团合租全流程：会员 A 开团（未发卡）→ 会员 B 经 ?gb=CODE 参团成团 → 双方各自收到独立卡密', async ({
    browser,
    page,
    request,
    baseURL,
  }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };
    const categoryId = await getDefaultCategoryId(request);

    const prodRes = await request.post('/api/admin/products', {
      headers: adminHeaders,
      data: {
        category_id: categoryId,
        slug: `m5-gb-${nonce}`,
        title: `M5拼团测试品-${nonce}`,
        base_price: 49,
        cost_price: 20,
        stock_mode: 'cards',
        delivery_type: 'auto',
        group_buy_enabled: true,
        group_buy_size: 2,
        group_buy_price: 29.9,
        group_buy_hours: 24,
        specs: [{ id: 'default', name: '合租席位', price: 49, cost_price: 20 }],
      },
    });
    await expect(prodRes).toBeOK();
    const { id: prodId } = (await prodRes.json()) as { id: number };

    const cards = [`GB-CARD-1-${nonce}`, `GB-CARD-2-${nonce}`, `GB-CARD-3-${nonce}`, `GB-CARD-4-${nonce}`];
    await expect(
      await request.post(`/api/admin/products/${prodId}/cards`, {
        headers: adminHeaders,
        data: { spec_id: 'default', lines: cards.join('\n') },
      })
    ).toBeOK();

    const memberA = await createMemberWithBalance(
      request,
      adminToken,
      `gb_a_${nonce}@example.test`,
      `拼团团长甲-${nonce}`,
      100
    );
    const memberB = await createMemberWithBalance(
      request,
      adminToken,
      `gb_b_${nonce}@example.test`,
      `拼团团员乙-${nonce}`,
      100
    );

    // 会员 A 登录开团
    await page.goto('/');
    await page.evaluate((t) => localStorage.setItem('accthub_token', t), memberA.token);
    await page.goto(`/item/${prodId}`);
    await page.getByRole('button', { name: '发起新拼团（¥29.90）', exact: true }).click();
    await page.getByRole('button', { name: /站内钱包余额支付/ }).click();

    const orderARespPromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/orders' && res.request().method() === 'POST'
    );
    await page.getByRole('button', { name: /确认结算并签发凭证 · ¥29\.90/ }).click();
    const orderAResp = await orderARespPromise;
    expect(orderAResp.ok()).toBe(true);
    const orderAJson = (await orderAResp.json()) as {
      order: { order_no: string; status: string; delivered_payload: string };
    };
    expect(orderAJson.order.status).toBe('grouping');
    expect(orderAJson.order.delivered_payload).toBe('');
    await expect(page.getByText(/GB-CARD-/)).toHaveCount(0);

    // 在会员中心订单确认呈「拼团中」未发卡
    await page.goto('/account/orders');
    const cardAArticle = page.locator('article').filter({ hasText: orderAJson.order.order_no });
    await expect(cardAArticle).toContainText('拼团中');
    await expect(cardAArticle).not.toContainText('GB-CARD-');

    // 读取开放团号
    const prodDetailRes = await request.get(`/api/storefront/products/${prodId}`);
    await expect(prodDetailRes).toBeOK();
    const prodDetailJson = (await prodDetailRes.json()) as {
      open_group_buys: Array<{ code: string; remaining_slots: number }>;
    };
    expect(prodDetailJson.open_group_buys.length).toBeGreaterThanOrEqual(1);
    const groupBuyCode = prodDetailJson.open_group_buys[0].code;

    // 会员 B 使用隔离浏览器上下文经 ?gb=CODE 参团成团
    const ctxB = await browser.newContext({ baseURL, locale: 'zh-CN' });
    const assertCleanB = await prepareIsolatedContext(ctxB);
    let cardBText = '';
    try {
      const pageB = await ctxB.newPage();
      await pageB.addInitScript(() => sessionStorage.setItem('accthub_popup_seen_1', '1'));
      await pageB.goto('/');
      await pageB.evaluate((t) => localStorage.setItem('accthub_token', t), memberB.token);
      await pageB.goto(`/item/${prodId}?gb=${encodeURIComponent(groupBuyCode)}`);

      await expect(pageB.getByRole('button', { name: '已选参团', exact: true })).toBeVisible();
      await pageB.getByRole('button', { name: /站内钱包余额支付/ }).click();

      const orderBRespPromise = pageB.waitForResponse(
        (res) => new URL(res.url()).pathname === '/api/orders' && res.request().method() === 'POST'
      );
      await pageB.getByRole('button', { name: /确认结算并签发凭证 · ¥29\.90/ }).click();
      const orderBResp = await orderBRespPromise;
      expect(orderBResp.ok()).toBe(true);
      const orderBJson = (await orderBResp.json()) as {
        order: { order_no: string; status: string; delivered_payload: string };
      };
      expect(orderBJson.order.status).toBe('delivered');
      expect(orderBJson.order.delivered_payload).toMatch(/GB-CARD-\d-/);

      await pageB.goto('/account/orders');
      const cardBArticle = pageB.locator('article').filter({ hasText: orderBJson.order.order_no });
      await expect(cardBArticle).toContainText('已自动交付');
      await cardBArticle.getByRole('button', { name: '查看凭证', exact: true }).click();
      const matchedB = (await cardBArticle.textContent())?.match(/GB-CARD-\d+-[a-f0-9]+/)?.[0];
      expect(matchedB).toBeTruthy();
      cardBText = matchedB || '';
      assertCleanB();
    } finally {
      await ctxB.close();
    }

    // 切回会员 A 上下文刷新 /account/orders，验证已自动交付并获得另一张互不重复的卡密
    await page.reload();
    const cardAArticleAfter = page.locator('article').filter({ hasText: orderAJson.order.order_no });
    await expect(cardAArticleAfter).toContainText('已自动交付');
    await cardAArticleAfter.getByRole('button', { name: '查看凭证', exact: true }).click();
    const matchedA = (await cardAArticleAfter.textContent())?.match(/GB-CARD-\d+-[a-f0-9]+/)?.[0];
    expect(matchedA).toBeTruthy();
    expect(matchedA).not.toBe(cardBText);
  });

  test('卡密预选（选号加价）闭环：界面选号加价试算 + 精准交付选中卡密 + 已售标签下线', async ({
    page,
    request,
  }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };
    await ensureMailDeliveryEnabled(request, adminToken);
    const categoryId = await getDefaultCategoryId(request);

    const prodRes = await request.post('/api/admin/products', {
      headers: adminHeaders,
      data: {
        category_id: categoryId,
        slug: `m5-pick-${nonce}`,
        title: `M5选号测试品-${nonce}`,
        base_price: 100,
        cost_price: 50,
        stock_mode: 'cards',
        delivery_type: 'auto',
        allow_card_selection: true,
        card_select_fee: 0,
        specs: [{ id: 'default', name: '标准号段', price: 100, cost_price: 50 }],
      },
    });
    await expect(prodRes).toBeOK();
    const { id: prodId } = (await prodRes.json()) as { id: number };

    const pickedCard = `PICK-US-${nonce}`;
    const stdCard = `PICK-STD-${nonce}`;
    await expect(
      await request.post(`/api/admin/products/${prodId}/cards`, {
        headers: adminHeaders,
        data: {
          spec_id: 'default',
          lines: `美区极品号||12||${pickedCard}\n普通标准号||0||${stdCard}`,
        },
      })
    ).toBeOK();

    await page.goto(`/item/${prodId}`);
    const picker = page
      .locator('aside select')
      .filter({ has: page.locator('option', { hasText: '美区极品号' }) });
    await expect(picker).toBeVisible();
    const vipOptionVal = await picker.locator('option', { hasText: '美区极品号' }).getAttribute('value');
    expect(vipOptionVal).toBeTruthy();
    await picker.selectOption(vipOptionVal || '');

    await expect(page.getByText('已指定预选卡密，单次固定购买 1 件', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: '增加数量', exact: true })).toBeDisabled();
    await expect(
      page.getByRole('button', { name: '确认结算并签发凭证 · ¥112.00', exact: true })
    ).toBeVisible();

    await page.getByLabel(/收货.*邮箱/).fill(`pick_${nonce}@example.test`);
    await page.getByRole('button', { name: /易支付/ }).click();
    const orderRespPromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/orders' && res.request().method() === 'POST'
    );
    await page.getByRole('button', { name: '确认结算并签发凭证 · ¥112.00', exact: true }).click();
    const orderResp = await orderRespPromise;
    expect(orderResp.ok()).toBe(true);
    const orderJson = (await orderResp.json()) as {
      order: { public_order_no: string; total_amount: number };
    };
    expect(orderJson.order.total_amount).toBe(112);

    const cashier = page.getByRole('dialog', { name: '在线收银台' });
    await cashier.getByRole('button', { name: '沙盒模拟付款回调' }).click();
    await expect(cashier).toBeHidden();

    // 通过公共查单页核对精准交付了预选卡密而非普通卡密
    await lookupOrderOnOrdersPage(page, orderJson.order.public_order_no);
    const orderArticle = page.locator('article').filter({ hasText: orderJson.order.public_order_no });
    await expect(orderArticle).toContainText(pickedCard);
    await expect(orderArticle).not.toContainText(stdCard);

    // 重新进入商品页验证已售出的「美区极品号」标签已下线
    await page.goto(`/item/${prodId}`);
    const pickerAfter = page
      .locator('aside select')
      .filter({ has: page.locator('option', { hasText: '普通标准号' }) });
    await expect(pickerAfter).toBeVisible();
    await expect(pickerAfter.locator('option', { hasText: '美区极品号' })).toHaveCount(0);
  });

  test('组合套餐（Bundle）闭环：子商品库存聚合展示 + 一次下单原子发放多商品卡密', async ({
    page,
    request,
  }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };
    await ensureMailDeliveryEnabled(request, adminToken);
    const categoryId = await getDefaultCategoryId(request);

    const sub1Title = `M5套餐子项甲-${nonce}`;
    const sub2Title = `M5套餐子项乙-${nonce}`;
    const card1 = `BDL-1-${nonce}`;
    const card2 = `BDL-2-${nonce}`;

    const createSub = async (slug: string, title: string, price: number, costPrice: number, card: string) => {
      const res = await request.post('/api/admin/products', {
        headers: adminHeaders,
        data: {
          category_id: categoryId,
          slug,
          title,
          base_price: price,
          cost_price: costPrice,
          stock_mode: 'cards',
          delivery_type: 'auto',
          specs: [{ id: 'default', name: '子规格', price, cost_price: costPrice }],
        },
      });
      await expect(res).toBeOK();
      const { id } = (await res.json()) as { id: number };
      await expect(
        await request.post(`/api/admin/products/${id}/cards`, {
          headers: adminHeaders,
          data: { spec_id: 'default', lines: card },
        })
      ).toBeOK();
      return id;
    };

    const sub1Id = await createSub(`m5-sub1-${nonce}`, sub1Title, 80, 40, card1);
    const sub2Id = await createSub(`m5-sub2-${nonce}`, sub2Title, 90, 45, card2);

    const bundleRes = await request.post('/api/admin/products', {
      headers: adminHeaders,
      data: {
        category_id: categoryId,
        slug: `m5-bundle-${nonce}`,
        title: `M5组合套餐-${nonce}`,
        base_price: 150,
        cost_price: 85,
        stock_mode: 'cards',
        delivery_type: 'auto',
        specs: [{ id: 'default', name: '联合套餐', price: 150, cost_price: 85 }],
        bundle_items: [
          { product_id: sub1Id, spec_id: 'default', quantity: 1, title: sub1Title },
          { product_id: sub2Id, spec_id: 'default', quantity: 1, title: sub2Title },
        ],
      },
    });
    await expect(bundleRes).toBeOK();
    const { id: bundleId } = (await bundleRes.json()) as { id: number };

    await page.goto(`/item/${bundleId}`);
    await expect(page.getByText('组合套餐内含清单', { exact: true })).toBeVisible();
    await expect(page.getByText(sub1Title, { exact: true })).toBeVisible();
    await expect(page.getByText(sub2Title, { exact: true })).toBeVisible();
    await expect(page.getByText('子库存 1', { exact: true })).toHaveCount(2);

    await page.getByLabel(/收货.*邮箱/).fill(`bundle_${nonce}@example.test`);
    await page.getByRole('button', { name: /易支付/ }).click();
    const orderRespPromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/orders' && res.request().method() === 'POST'
    );
    await page.getByRole('button', { name: /确认结算并签发凭证 · ¥150\.00/ }).click();
    const orderResp = await orderRespPromise;
    expect(orderResp.ok()).toBe(true);
    const { order } = (await orderResp.json()) as { order: { public_order_no: string } };

    const cashier = page.getByRole('dialog', { name: '在线收银台' });
    await cashier.getByRole('button', { name: '沙盒模拟付款回调' }).click();
    await expect(cashier).toBeHidden();

    // 在查单页验证合并交付了全部子商品卡密
    await lookupOrderOnOrdersPage(page, order.public_order_no);
    await expect(page.locator('body')).toContainText(card1);
    await expect(page.locator('body')).toContainText(card2);

    // 验证套餐实时库存清零
    const bundleAfter = await request.get(`/api/storefront/products/${bundleId}`);
    await expect(bundleAfter).toBeOK();
    expect(
      ((await bundleAfter.json()) as { product: { available_stock: number } }).product.available_stock
    ).toBe(0);
  });

  test('限时秒杀（Flash Sale）闭环：秒杀倒计时与价格结算 + 抢光恢复原价', async ({ page, request }) => {
    const nonce = randomUUID().slice(0, 8);
    const adminToken = seededSession('admin');
    const adminHeaders = { Authorization: `Bearer ${adminToken}` };
    await ensureMailDeliveryEnabled(request, adminToken);
    const categoryId = await getDefaultCategoryId(request);

    const startIso = new Date(Date.now() - 3600_000).toISOString();
    const endIso = new Date(Date.now() + 24 * 3600_000).toISOString();
    const flashRes = await request.post('/api/admin/products', {
      headers: adminHeaders,
      data: {
        category_id: categoryId,
        slug: `m5-flash-${nonce}`,
        title: `M5秒杀测试品-${nonce}`,
        base_price: 168,
        cost_price: 60,
        stock_mode: 'cards',
        delivery_type: 'auto',
        flash_sale_price: 99,
        flash_sale_limit: 1,
        flash_sale_start_at: startIso,
        flash_sale_end_at: endIso,
        specs: [{ id: 'default', name: '秒杀规格', price: 168, cost_price: 60 }],
      },
    });
    await expect(flashRes).toBeOK();
    const { id: flashId } = (await flashRes.json()) as { id: number };

    await expect(
      await request.post(`/api/admin/products/${flashId}/cards`, {
        headers: adminHeaders,
        data: { spec_id: 'default', lines: `FLASH-1-${nonce}\nFLASH-2-${nonce}` },
      })
    ).toBeOK();

    await page.goto(`/item/${flashId}`);
    await expect(page.getByText('限时闪购进行中', { exact: true })).toBeVisible();
    await expect(page.getByText(/距结束/)).toBeVisible();
    await expect(page.getByText('仅剩 1 件', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('button', { name: '确认结算并签发凭证 · ¥99.00', exact: true })
    ).toBeVisible();

    await page.getByLabel(/收货.*邮箱/).fill(`flash_${nonce}@example.test`);
    await page.getByRole('button', { name: /易支付/ }).click();
    const orderRespPromise = page.waitForResponse(
      (res) => new URL(res.url()).pathname === '/api/orders' && res.request().method() === 'POST'
    );
    await page.getByRole('button', { name: '确认结算并签发凭证 · ¥99.00', exact: true }).click();
    const orderResp = await orderRespPromise;
    expect(orderResp.ok()).toBe(true);
    const orderJson = (await orderResp.json()) as { order: { total_amount: number } };
    expect(orderJson.order.total_amount).toBe(99);

    const cashier = page.getByRole('dialog', { name: '在线收银台' });
    await cashier.getByRole('button', { name: '沙盒模拟付款回调' }).click();
    await expect(cashier).toBeHidden();

    // 刷新页面：秒杀名额已抢光，价格恢复原价 ¥168.00
    await page.reload();
    await expect(page.getByText('本场秒杀名额已抢光', { exact: true })).toBeVisible();
    await expect(
      page.getByRole('button', { name: '确认结算并签发凭证 · ¥168.00', exact: true })
    ).toBeVisible();
  });
});
