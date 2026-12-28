import assert from 'node:assert/strict';
import { chromium, expect } from '@playwright/test';
export async function browserCheck(origin) {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors = [];
    page.on('request', (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/(topups|usdt|alipay|epay)$/.test(path)) errors.push(path);
    });
    page.on('pageerror', (error) => errors.push(error.name));
    page.on('response', (r) => {
      if (r.status() >= 400) errors.push([r.status(), new URL(r.url()).pathname]);
    });
    page.setDefaultTimeout(25000);
    await page.goto(origin);
    for (const lang of ['en', 'ja', 'ko', 'zh-TW', 'zh-CN']) {
      await page.locator('header select').selectOption(lang);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    }
    const openRole = async (role, tab, endpoint) => {
      await page.click('#logout');
      await page.click('.sign');
      await page.click(`#demo-${role}`);
      await page.click('.demo-banner summary');
      await expect(page.locator('#demo-Stripe')).toBeEnabled({ timeout: 15000 });
      await page.waitForLoadState('networkidle');
      const [response] = await Promise.all([
        page.waitForResponse((r) => new URL(r.url()).pathname === endpoint),
        page.click(tab),
      ]);
      assert.equal(response.status(), 200, endpoint);
      await response.finished();
      await page.waitForLoadState('networkidle');
    };
    await page.click('.sign');
    await expect(page.locator('#access')).toBeVisible();
    for (const role of ['member', 'agent', 'admin'])
      await expect(page.locator(`#access #demo-${role}`)).toBeEnabled();
    await page.click('#demo-member');
    const offer = page.locator('article[id^=offer-]').filter({ hasText: 'Studio' });
    await offer.getByRole('button', { name: '购买', exact: true }).click();
    await expect(page.locator('#preflight')).toContainText('50.00');
    const [purchase] = await Promise.all([
      page.waitForResponse(
        (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/orders'
      ),
      page.locator('dialog[open] button').last().click(),
    ]);
    assert.equal(purchase.ok(), true, `浏览器下单返回 ${purchase.status()}`);
    await expect(page.locator('article[data-order]')).toHaveCount(1, { timeout: 15000 });
    await page.click('.demo-banner summary');
    await page.click('#demo-Stripe');
    await expect(page.locator('#demo-Stripe')).toContainText('已到账');
    await page.click('#demo-voucher');
    await expect(page.locator('#demo-voucher')).toHaveCount(0);
    await page.waitForLoadState('networkidle');
    await openRole('admin', '#nav-manage', '/api/manage/desk/summary');
    await openRole('agent', '#nav-agent', '/api/agent/key');
    await expect(page.locator('.agent-overview #withdraw-form')).toBeVisible();
    page.once('dialog', (dialog) => dialog.accept());
    await page.click('#demo-reset');
    await page.click('.sign');
    await page.click('#demo-member');
    await expect(offer).toBeVisible();
    await expect(page.locator('article[data-order]')).toHaveCount(0);
    await page.waitForLoadState('networkidle');
    assert.deepEqual(errors, []);
    console.log('五语模拟登录、移动端购买、后台与分销入口、重置后新店通过');
  } finally {
    await browser.close();
  }
}
