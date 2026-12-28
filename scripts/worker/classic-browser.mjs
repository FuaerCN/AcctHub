import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium, expect } from '@playwright/test';
import { products } from './products.ts';

export async function classicBrowser(origin) {
  const browser = await chromium.launch();
  try {
    const errors = [];
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    page.setDefaultTimeout(18000);
    // 通过 Worker 本身验证静态资源与深链接，禁止外部字体影响回归。
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/(topups|usdt|alipay|epay)$/.test(path)) errors.push(path);
    });
    page.on('pageerror', (e) => errors.push(e.name));
    page.on('response', (r) => {
      if (r.status() >= 400) {
        console.log('HTTP', r.status(), new URL(r.url()).pathname, new URL(page.url()).pathname);
        errors.push([r.status(), new URL(r.url()).pathname]);
      }
    });
    const checked = new Set();
    const checkLayout = async (label) => {
      if (new URL(origin).hostname !== '127.0.0.1' || checked.has(label)) return;
      checked.add(label);
      const initial = page.viewportSize();
      try {
        for (const width of [1440, 1280, 1024, 768, 640, 390, 320]) {
          await page.setViewportSize({ width, height: 900 });
          const failures = await page.evaluate(async () => {
            await new Promise((resolve) =>
              requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
            );
            const problems = [];
            const root = document.documentElement;
            if (root.scrollWidth > root.clientWidth + 1) problems.push('页面横向溢出');
            const nav = document.querySelector('.classic-mast > nav');
            if (nav?.clientWidth && nav.scrollWidth > nav.clientWidth + 1) problems.push('导航挤入工具区');
            for (const group of document.querySelectorAll('[class*="space-y-"] > fieldset')) {
              const next = group.nextElementSibling;
              if (!group.offsetHeight || !next?.offsetHeight) continue;
              if (next.getBoundingClientRect().top - group.getBoundingClientRect().bottom < 2)
                problems.push('表单分组间距丢失');
            }
            return problems;
          });
          assert.deepEqual(failures, [], `${label} ${width}px ${failures.join('、')}`);
        }
      } finally {
        await page.setViewportSize(initial);
      }
    };
    const shot = async (label) => {
      await page.waitForLoadState('networkidle');
      await page.evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))
      );
      await expect(page.locator('main .animate-spin:visible,dialog .animate-spin:visible')).toHaveCount(0, {
        timeout: 12000,
      });
      await checkLayout(label);
      if (process.env.CLASSIC_SCREENSHOTS)
        await page.screenshot({
          animations: 'disabled',
          path: resolve(process.env.CLASSIC_SCREENSHOTS, `${label}.png`),
        });
    };
    const visit = async (path, label) => {
      await page.goto(new URL(path, origin).href);
      await page.waitForLoadState('networkidle');
      await expect(page.locator('#root')).not.toBeEmpty();
      await shot(label);
      console.log(label);
    };
    await visit('/', 'storefront');
    const currency = page.getByTestId('header-currency-select').first();
    const initialCurrency = await currency.inputValue();
    await currency.selectOption('USD');
    const rows = page.locator('.acct-catalog-row');
    await expect(rows.first()).toContainText('$');
    await expect(rows.nth(1)).toContainText('暂时无货');
    const columns = await page.locator('.acct-catalog-columns').evaluateAll((groups) =>
      groups.slice(0, 4).map((group) => {
        const [price, stock, action] = Array.from(group.children, (el) => el.getBoundingClientRect());
        return [price.right, stock.left + stock.width / 2, action.left, action.right];
      })
    );
    assert.equal(columns.length, 4);
    for (const row of columns.slice(1)) assert.deepEqual(row, columns[0]);
    await currency.selectOption(initialCurrency);
    await page.locator('header button:has(.theme-icon-to-dark)').first().click();
    await page.locator('main button:has(.lucide-layout-grid)').first().click();
    await page.getByTestId('header-locale-select').selectOption('en');
    await expect(page.locator('html')).toHaveAttribute('lang', 'en');
    await shot('storefront-dark');
    for (const language of ['ja', 'ko', 'zh-TW', 'zh-CN']) {
      await page.getByTestId('header-locale-select').selectOption(language);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
    }
    await page.locator('header button:has(.theme-icon-to-dark)').first().click();
    await page.locator('main button:has(.lucide-layout-list)').first().click();
    await page.keyboard.press('Control+k');
    await page.locator('dialog[open] input').first().fill('Gemini');
    await page.locator('dialog[open] button[type=submit]').click();
    await expect(page.locator('dialog[open]')).toContainText('Gemini Advanced');
    await shot('concierge-search');
    await page.keyboard.press('Escape');
    const link = await page
      .locator('a[href^="/item/"]')
      .filter({ hasText: 'Gemini Advanced' })
      .first()
      .getAttribute('href');
    assert.match(link, /^\/item\/[0-9a-f-]{36}$/);
    const plus = products.find((p) => p.title.startsWith('ChatGPT Plus'));
    assert.ok(plus);
    await visit(`/item/${plus.sku}`, 'product-detail');
    await expect(page.locator('main')).toContainText('ChatGPT Plus');
    const gap = await page.locator('label[for="order-coupon"]').evaluate((label) => {
      const payments = label.parentElement.previousElementSibling;
      return label.getBoundingClientRect().top - payments.getBoundingClientRect().bottom;
    });
    assert.ok(gap >= 16, `支付方式与优惠券间距过小，实际为 ${gap}px`);
    await visit(link, 'product-gemini');
    await visit('/?tenant=studio', 'agent-store');
    for (const role of ['admin', 'agent', 'member']) {
      await page.evaluate(() => sessionStorage.clear());
      await page.goto(origin);
      await page
        .getByRole('button', { name: /登录.*注册/ })
        .first()
        .click();
      await page.waitForSelector('#demo-member');
      await shot('demo-login');
      await page.click(`#demo-${role}`);
      await page.waitForFunction(() => !!sessionStorage.getItem('accthub.store.session'));
      await page.waitForLoadState('networkidle');
      if (role === 'admin') {
        await visit('/admin', 'admin-overview');
        await expect(page.locator('main')).toContainText('运营概览');
      } else if (role === 'agent') {
        await visit('/agent', 'agent-portal');
        await expect(page.locator('main')).toContainText('提现记录');
      }
      if (role !== 'member') {
        const tabs = await page
          .locator('aside [data-tab]:visible')
          .evaluateAll((nodes) => nodes.map((n) => n.dataset.tab));
        assert.equal(tabs.length, role === 'agent' ? 11 : 14);
        for (const tab of tabs) {
          if (tab === 'overview') continue;
          console.log('tab', role, tab);
          const nav = page.locator(`aside [data-tab="${tab}"]:visible`).first();
          await nav.click();
          await expect(nav).toHaveAttribute('aria-current', 'page');
          await page.waitForLoadState('networkidle');
          await shot(`${role}-${tab}`);
          if (role === 'agent' && tab === 'store_orders') {
            const retry = page.getByRole('button', { name: '补扣底价并发卡' });
            await expect(retry).toHaveCount(1);
            await retry.click();
            await expect(retry).toHaveCount(0);
            await expect(page.locator('main')).toContainText('AH-2026-001');
          }
        }
        if (role === 'admin') {
          await page.locator('aside [data-tab="products"]:visible').first().click();
          await page.locator('[data-edit-product]').first().click();
          await page.waitForSelector('[data-mode="preview"]');
          await shot('admin-editor');
          await page.locator('[data-mode="preview"]').click();
          await page.waitForLoadState('networkidle');
          await shot('admin-editor-preview');
        }
      }
    }
    const notes = products.find((x) => x.title.startsWith('Netflix 4K 家庭组'));
    assert.ok(notes);
    await visit(`/item/${notes.sku}`, 'product-groupbuy');
    await expect(page.locator('main')).toContainText('19.90');
    for (const action of ['refund', 'claim']) {
      await page.goto(origin + link);
      if (action === 'refund') {
        const coupon = page.locator('#order-coupon');
        await coupon.fill('BETA2');
        const quote = page.waitForResponse((r) => r.url().endsWith('/api/quote'));
        await coupon.press('Enter');
        assert.equal((await (await quote).json()).price, '3790');
        await expect(page.locator('main')).toContainText('37.90');
      }
      const pay = page.locator('main button[type=submit]').last();
      await expect(pay).toBeEnabled({ timeout: 15000 });
      const pending = page.waitForResponse(
        (r) => r.url() === `${origin}/api/orders` && r.request().method() === 'POST'
      );
      await pay.click();
      const result = await pending;
      assert.equal(result.status(), 200);
      const { id, price } = await result.json();
      assert.equal(price, action === 'refund' ? '3790' : '3890');
      await page.waitForLoadState('networkidle');
      await visit('/orders', 'orders');
      await page.locator(`[data-action=${action}]`).first().click();
      const finish = page.waitForResponse((r) => r.url() === `${origin}/api/orders/${id}/${action}`);
      await page.locator('dialog[open] button').last().click();
      const response = await finish;
      assert.equal(response.status(), 200);
      assert.equal((await response.json()).state, action === 'claim' ? 'claimed' : 'refunded');
      await page.waitForLoadState('networkidle');
    }
    const summary = page.waitForResponse((r) => r.url().endsWith('/api/finance/overview'));
    await page.goto(`${origin}/account`);
    const overview = await (await summary).json();
    assert.equal(overview.wallet, '1110');
    assert.equal(overview.counts.total, 2);
    await expect(page.locator('main')).toContainText('¥11.10');
    await shot('account-purchases');
    await visit('/account/affiliate', 'affiliate');
    await visit('/account/tickets', 'tickets');
    await visit('/account/recharge', 'recharge');
    const topup = page.locator('form').filter({ has: page.locator('#recharge-custom-amt') });
    await topup.locator('select').selectOption('Epay');
    const credited = page.waitForResponse(
      (r) => r.url().endsWith('/demo/cashier') && r.request().method() === 'POST'
    );
    await topup.locator('button[type=submit]').click();
    assert.ok((await (await credited).json()).paid.includes('Epay'));
    await expect(page.locator('dialog[open]')).toContainText('20.00');
    await shot('recharge-success');
    await page.goto(origin);
    await page.click('.demo-banner summary');
    await page.click('#demo-Stripe');
    await expect(page.locator('#demo-Stripe')).toContainText('已到账');
    await page.click('#demo-voucher');
    await expect(page.locator('#demo-voucher')).toHaveCount(0);
    await page.waitForLoadState('networkidle');
    for (const mode of ['start', 'join']) {
      if (mode === 'join') {
        await page.locator('[aria-controls="acct-header-account-menu"]').first().click();
        const loggedOut = page.waitForResponse((r) => r.url().endsWith('/api/auth/logout'));
        await page.locator('#acct-header-account-menu button:has(.lucide-log-out)').click();
        await page
          .getByRole('button', { name: /登录.*注册/ })
          .first()
          .click();
        assert.equal((await loggedOut).status(), 200);
        await page.click('#demo-agent');
        await page.waitForSelector('.demo-banner summary');
        await page.waitForLoadState('networkidle');
      }
      await page.goto(`${origin}/item/${notes.sku}`);
      await page.locator(`[data-group-mode="${mode}"]:visible`).first().click();
      const pending = page.waitForResponse(
        (r) => r.url().endsWith('/join') && r.request().method() === 'POST'
      );
      await page.locator('main button[type=submit]').last().click();
      assert.equal((await pending).status(), 200);
      await page.waitForLoadState('networkidle');
    }
    await page.click('.demo-banner summary');
    page.once('dialog', (dialog) => dialog.accept());
    const revoked = page.waitForResponse((r) => r.url().endsWith('/api/auth/logout'));
    await page.click('#demo-reset');
    assert.equal((await revoked).status(), 200);
    await page
      .getByRole('button', { name: /登录.*注册/ })
      .first()
      .click();
    await page.click('#demo-member');
    await page.waitForSelector('.demo-banner summary');
    await page.waitForLoadState('networkidle');
    await page.setViewportSize({ width: 390, height: 844 });
    await visit('/', 'mobile');
    for (const language of ['en', 'ja', 'ko', 'zh-TW', 'zh-CN']) {
      await page.getByTestId('header-locale-select').selectOption(language);
      await expect(page.locator('html')).toHaveAttribute('lang', language);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), language);
      await checkLayout(`locale-${language}`);
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    for (const path of [
      'account',
      'account/security',
      'account/orders',
      'account/billing',
      'account/store',
      '2fa',
      'help',
      'docs',
      'legal/privacy',
      'legal/terms',
      'legal/refund',
      'setup',
      'oauth/callback',
      'sso/callback',
    ]) {
      await visit(`/${path}`, path.replace('/', '-'));
      if (path === 'account/security') await expect(page.locator('[data-current-session]')).toHaveCount(1);
    }
    assert.deepEqual(errors, []);
    console.log('原版入口、三角色、余额下单、退款重购领取及路由加载检查通过');
  } finally {
    await browser.close();
  }
}
