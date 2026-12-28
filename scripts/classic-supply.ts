import assert from 'node:assert/strict';
import { expect, type Page } from '@playwright/test';

// 空库不造外采数据。用正式首位店主会话核对授权入口、分值转换、保存后重读和窄屏布局。
export async function classicSupply(page: Page) {
  const response = (path: string, method = 'GET') =>
    page.waitForResponse(
      (r) => new URL(r.url()).pathname === `/api/${path}` && r.request().method() === method
    );
  const tab = async (id: string) => page.locator(`aside [data-tab="${id}"]:visible`).click();
  const inspect = async (selector: string) => {
    const panel = page.locator(selector);
    await expect(panel).toBeVisible();
    for (const width of [320, 1440]) {
      await page.setViewportSize({ width, height: 820 });
      await expect(panel).toBeVisible();
      assert.ok(
        await panel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1),
        `${selector} 在 ${width} 像素宽度下溢出`
      );
    }
  };
  const viewport = page.viewportSize();
  try {
    await tab('products');
    const catalog = response('branches/prepurchases');
    await page.locator('[data-prepurchase="policy"] summary').click();
    assert.equal((await catalog).status(), 200);
    await inspect('[data-prepurchase="policy"]');
    await tab('agents');
    await page.getByRole('tab', { name: '全局策略与费率' }).click();
    const fees = page.locator('[data-platform-fees]');
    await fees.locator('summary').click();
    await fees.locator('[name="fixed"]').fill('0.20');
    await fees.locator('[name="bps"]').fill('3.25');
    await fees.locator('[name="cap"]').fill('12.50');
    await inspect('[data-platform-fees]');
    const save = response('branches/fees', 'POST');
    const reload = response('branches/fees');
    await fees.locator('button[type="submit"]').click();
    assert.equal((await save).status(), 200);
    const refreshed = await reload;
    assert.equal(refreshed.status(), 200);
    expect(await refreshed.json()).toMatchObject({
      rules: [{ fixed: '20', bps: 325, cap: '1250', revision: 1, enabled: true }],
    });
    await tab('upstreams');
    await page.locator('[data-upstream-tab="ledger"]').click();
    const grants = response('upstream/permissions');
    const orders = response('upstream/alternatives');
    await page.locator('[data-upstream-access] summary').click();
    assert.equal((await grants).status(), 200);
    assert.equal((await orders).status(), 200);
    await inspect('[data-upstream-access]');
  } finally {
    if (viewport) await page.setViewportSize(viewport);
  }
}
