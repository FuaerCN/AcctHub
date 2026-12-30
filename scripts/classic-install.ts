import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { chromium, expect, webkit } from '@playwright/test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from '../apps/api/app.ts';
import { classicSupply } from './classic-supply.ts';
import { waitForMemory } from './temporary-postgres.ts';

if (
  !process.env.ACCT_TEST_URL?.startsWith('postgres://accthub_runtime:') ||
  new URL(process.env.ACCT_TEST_URL).hostname !== '127.0.0.1'
)
  throw new Error('只允许临时本地数据库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 3 });
const app = createApp(drizzle(client));
const root = './apps/web/dist';
app.use('/*', serveStatic({ root }));
app.get('*', (c) =>
  c.req.path.startsWith('/api/') ? c.notFound() : c.html(readFileSync(`${root}/index.html`, 'utf8'))
);
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
try {
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const origin = `http://127.0.0.1:${address.port}`;
  const path = '/api/setup/initialize';
  const submit = () =>
    fetch(origin + path, {
      method: 'POST',
      headers: { origin, 'Content-Type': 'application/json' },
      body: '{}',
    });
  assert.equal((await submit()).status, 403);
  process.env.STORE_SETUP_SECRET = randomBytes(32).toString('hex');
  await waitForMemory('正式版安装浏览器');
  const password = randomBytes(24).toString('hex');
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    const errors: string[] = [];
    page.on('dialog', (dialog) => {
      errors.push(dialog.type());
      void dialog.dismiss();
    });
    page.on('pageerror', (e) => errors.push(e.name));
    await page.route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
    );
    page.on('response', (res) => {
      const url = new URL(res.url());
      if (res.status() >= 400 && url.pathname.startsWith('/api/'))
        errors.push(`${res.status()} ${url.pathname}`);
    });
    await page.goto(`${origin}/setup`);
    await expect(page.locator('#setup-email')).toBeVisible();
    await page.fill('#setup-secret', process.env.STORE_SETUP_SECRET);
    await page.fill('#setup-email', 'owner@example.invalid');
    await page.fill('#setup-password', password);
    await page.fill('#setup-brand', '蓝山数字商店');
    const installed = page.waitForResponse((r) => r.url() === origin + path);
    await page.locator('form:has(#setup-email) button[type=submit]').click();
    assert.equal((await installed).status(), 200);
    await page.waitForURL(`${origin}/admin`);
    await expect(page.locator('aside [data-tab]:visible')).toHaveCount(14);
    const summary = page.waitForResponse((r) => r.url().endsWith('/api/manage/desk/summary'));
    await page.locator('[data-tool="desk"]').click();
    assert.equal((await summary).status(), 200);
    await expect(page.locator('[data-panel="desk"]')).toBeVisible();
    await page.locator('[data-tool="desk"]').click();
    await classicSupply(page);
    assert.equal((await submit()).status, 403);
    await page.goto(origin);
    await expect(page.locator('header')).toContainText('蓝山数字商店');
    await page.locator('[aria-controls="acct-header-account-menu"]').first().click();
    await page.locator('#acct-header-account-menu button:has(.lucide-log-out)').click();
    await page
      .getByRole('button', { name: /登录.*注册/ })
      .first()
      .click();
    await expect(page.locator('dialog[open]')).toBeVisible();
    await expect(page.locator('#demo-member,#demo-admin,#demo-agent,.demo-banner')).toHaveCount(0);
    for (const width of [1440, 1280, 1024, 768, 640, 390, 320]) {
      await page.setViewportSize({ width, height: 900 });
      const fits = await page.evaluate(() => {
        const root = document.documentElement;
        const nav = document.querySelector('.classic-mast > nav');
        return (
          root.scrollWidth <= root.clientWidth + 1 &&
          (!nav?.clientWidth || nav.scrollWidth <= nav.clientWidth + 1)
        );
      });
      assert.ok(fits, `登录界面溢出 ${width}px`);
    }
    assert.deepEqual(errors, []);
    console.log('正式版空库安装、管理员工作台、重复初始化拒绝、品牌和登录入口验证通过');
  } finally {
    await browser.close();
  }
  if (existsSync(webkit.executablePath()) || process.env.PLAYWRIGHT_PROJECTS?.split(',').includes('webkit')) {
    await waitForMemory('正式版 WebKit');
    const engine = await webkit.launch();
    try {
      for (const width of [1024, 390, 1440, 1280]) {
        const page = await engine.newPage({ viewport: { width, height: 900 }, locale: 'zh-CN' });
        try {
          page.setDefaultTimeout(15000);
          const errors: string[] = [];
          page.on('pageerror', (e) => errors.push(e.name));
          let release!: () => void;
          const gate = new Promise<void>((resolve) => {
            release = resolve;
          });
          const chunk = '**/AdminTicketsPanel-*.js';
          await page.route('**/*', (route) =>
            new URL(route.request().url()).origin === origin ? route.continue() : route.abort()
          );
          await page.goto(origin);
          const login = page.getByRole('button', { name: /登录.*注册/ }).first();
          const modal = page.locator('dialog[open][aria-labelledby="auth-dialog-title"]');
          for (const key of ['Escape', 'click']) {
            await login.focus();
            await login.press('Enter');
            await expect(modal).toHaveAccessibleName(/蓝山数字商店/);
            await expect(modal).toHaveAccessibleDescription(/\S/);
            if (key === 'Escape') await page.keyboard.press(key);
            else await modal.getByRole('button', { name: '关闭弹窗' }).click();
            await expect(login).toBeFocused();
          }
          await login.click();
          await modal.locator('#auth-email').fill('owner@example.invalid');
          await modal.locator('#auth-password').fill(password);
          await modal.locator('button[type=submit]').click();
          await expect(page.locator('[aria-controls="acct-header-account-menu"]').first()).toBeVisible();
          await page.goto(`${origin}/admin`);
          const toggle = page.getByRole('button', { name: '打开后台导航' });
          await expect(page.locator('h1[aria-live]')).toBeVisible();
          const select = async (name: string) => {
            const mobile = await toggle.isVisible();
            if (mobile) {
              await toggle.click();
              await expect(page.getByRole('dialog', { name: '运营总控导航' })).toBeVisible();
            }
            const scope = mobile ? 'dialog[open]' : 'aside';
            const button = page.locator(`${scope} [data-tab="${name}"]:visible`);
            const label = await button.locator('span.truncate').textContent();
            assert.ok(label);
            await button.click();
            if (mobile) await expect(page.locator('dialog.acct-mobile-drawer[open]')).toHaveCount(0);
            else await expect(button).toHaveAttribute('aria-current', 'page');
            await expect(page.locator('h1[aria-live]')).toHaveText(label);
          };
          let held = false;
          await page.route(chunk, async (route) => {
            held = true;
            await gate;
            await route.continue();
          });
          try {
            await select('tickets');
            await expect.poll(() => held).toBe(true);
            await select('finance');
            await select('tickets');
          } finally {
            release();
          }
          await expect(
            page.getByRole('heading', { name: '全站售后工单总控中心', exact: true })
          ).toBeVisible();
          assert.deepEqual(errors, []);
          console.log('正式版 WebKit 登录、焦点返回、工单延迟加载与切换通过', width);
        } finally {
          await page.close();
        }
      }
    } finally {
      await engine.close();
    }
  }
} finally {
  server.close();
  await client.end();
}
