import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { chromium, expect } from '@playwright/test';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from '../apps/api/app.ts';
import { processNext } from '../packages/jobs/timeline.ts';
import { balance, reconcile } from '../packages/ledger/index.ts';
import { drainMail } from '../packages/mail/index.ts';
import { configureLimit } from '../packages/store/fulfillment.ts';
import { fixture } from './store-fixture.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('仅支持独立测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
app.use('/*', serveStatic({ root: './apps/web/dist' }));
const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 });
try {
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('未获取测试端口');
  const { tenant, slug, email, password } = await fixture(db);
  await db.execute(
    sql`update offers set translations='{"en":{"title":"Personal license","category":"Keys","description":"English edition"}}'::jsonb where tenant=${tenant}`
  );
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    const closed = () => expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 15000 });
    page.on('response', (r) => {
      if (r.status() >= 500) {
        const failure = [r.status(), new URL(r.url()).pathname].join(' ');
        console.error(failure);
        errors.push(failure);
      }
    });
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.goto(`http://127.0.0.1:${addr.port}/`);
    for (const lang of ['en', 'ko', 'ja', 'zh-TW', 'zh-CN']) {
      await page.locator('select').selectOption(lang);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
    }
    await page.fill('[name=slug]', slug);
    await expect(page.getByText('单人数字授权')).toBeVisible();
    await page.locator('header select').selectOption('en');
    await expect(page.getByText('Personal license')).toBeVisible();
    await page.locator('header select').selectOption('zh-CN');
    await expect(page.getByText('单人数字授权')).toBeVisible();
    await page.fill('[name=email]', email);
    await page.fill('[name=password]', password);
    await page.click('#auth-submit');
    await page.locator('#nav-store').click();
    // 服务器已提交但浏览器未收到回执，刷新后只允许重试原请求。
    await page.route('**/api/orders', async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      await route.fetch();
      await route.abort();
    });
    await page.getByRole('button', { name: '购买', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '购买', exact: true }).click();
    await expect(page.getByRole('dialog').getByRole('alert')).toBeVisible();
    await page.unroute('**/api/orders');
    await page.reload();
    await page.getByRole('button', { name: '重试', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '重试', exact: true }).click();
    await closed();
    await expect(page.getByRole('button', { name: '申请退款', exact: true })).toHaveCount(1);
    for (const name of ['申请退款', '购买', '领取授权']) {
      await page.getByRole('button', { name, exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
      await closed();
    }
    await expect(page.getByText('复制授权编号')).toBeVisible();
    await page.reload();
    await page.click('#nav-finance');
    await page.getByText('财务期间与巡检', { exact: true }).click();
    const [download] = await Promise.all([
      page.waitForEvent('download'),
      page.getByText('导出 CSV', { exact: true }).click(),
    ]);
    const csv = await (await import('node:fs/promises')).readFile(await download.path(), 'utf8');
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain('12.90');
    await download.delete();
    await page.getByText('渠道日结核对', { exact: true }).click();
    const statement = page
      .locator('details')
      .filter({ has: page.getByText('渠道日结核对', { exact: true }) });
    await statement.locator('input[type=file]').setInputFiles({
      name: 'settlement.json',
      mimeType: 'application/json',
      buffer: Buffer.from(
        JSON.stringify({ tenant, day: '2025-01-01', channel: 'stripe', complete: true, rows: [] })
      ),
    });
    await statement.getByRole('button', { name: '核对', exact: true }).click();
    await expect(statement.getByText(/差异 0/)).toBeVisible();
    await page.click('#nav-manage');
    await page.getByText('卡密密钥轮换', { exact: true }).click();
    await page.getByRole('button', { name: '启用版本 2', exact: true }).click();
    await expect(page.getByText(/当前版本 · 2/)).toBeVisible();
    await page.getByText('暂停交易', { exact: true }).first().click();
    await page.fill('input[name=reason]', '维护');
    await page.getByRole('button', { name: '暂停交易', exact: true }).click();
    await expect(page.getByRole('button', { name: '恢复交易', exact: true })).toBeVisible();
    await page.click('#nav-store');
    await expect(page.getByRole('button', { name: '购买', exact: true })).toBeDisabled();
    await page.click('#nav-manage');
    await page.fill('input[name=reason]', '维护结束');
    await page.getByRole('button', { name: '恢复交易', exact: true }).click();
    await expect(page.getByText('暂停交易', { exact: true }).first()).toBeVisible();
    await page.fill('#voucher-form [name=cents]', '12.90');
    await page.click('#voucher-form button');
    const code = await page.locator('#voucher-code').textContent();
    if (!code) throw new Error('未生成兑换码');
    await page.click('#nav-account');
    await page.fill('[name=bps]', '1000');
    const [saved] = await Promise.all([
      page.waitForResponse((r) => r.url().endsWith('/api/referrals') && r.request().method() === 'POST'),
      page.locator('form:has([name=bps]) button[type=submit]').click(),
    ]);
    expect(saved.status()).toBe(200);
    const invitation = await page.locator('input[aria-label="邀请注册"]').inputValue();
    await page.click('#logout');
    await expect(page.locator('#register-mode')).toBeVisible();
    await page.goto(invitation);
    await expect(page.locator('#register-mode')).toHaveAttribute('aria-pressed', 'true');
    await expect(page.locator('[name=slug]')).toHaveValue(slug);
    await page.fill('[name=email]', 'guest@example.com');
    await page.fill('[name=password]', password);
    await page.click('#auth-submit');
    await page.getByRole('button', { name: '购买', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '前往充值' }).click();
    await page.reload();
    await expect(page.locator('#funding')).toContainText('12.90');
    await page.fill('#redeem-form input', code);
    await page.click('#redeem-form button');
    await expect(page.locator('#redeem-form [role=status]')).toContainText('12.90');
    await expect(page.getByRole('button', { name: '申请退款', exact: true })).toHaveCount(0);
    const [admin] = await db.execute<{ buyer: string }>(
      sql`select buyer from accounts where tenant=${tenant} and role='admin'`
    );
    const policy = { minutes: 60, capacity: 1, version: 0, reviewCents: '1000' };
    expect(await configureLimit(db, { tenant, buyer: admin.buyer }, policy)).toBe(true);
    await page.click('#resume-buy');
    await page.getByRole('dialog').getByRole('button', { name: '购买', exact: true }).click();
    await closed();
    await expect(page.getByText('店铺已达发货上限，请稍后再试。', { exact: true })).toBeVisible();
    expect(
      await configureLimit(db, { tenant, buyer: admin.buyer }, { ...policy, capacity: 0, version: 1 })
    ).toBe(true);
    await page.getByRole('button', { name: '购买', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '购买', exact: true }).click();
    await expect(page.locator('.order').filter({ hasText: '待审核' })).toHaveCount(1);
    await expect(page.getByRole('button', { name: '领取授权', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: '申请退款', exact: true }).click();
    await page.getByRole('dialog').getByRole('button', { name: '申请退款', exact: true }).click();
    await closed();
    await expect(page.locator('#nav-manage')).toHaveCount(0);
    expect(new URL(page.url()).searchParams.has('invite')).toBe(false);
    await page.click('#logout');
    await expect(page.locator('#register-mode')).toBeVisible();
    // 此处只允许进程内模拟投递，禁止发送外部邮件。
    process.env.RESEND_API_KEY = 'mock';
    process.env.MAIL_FROM = 'store@example.org';
    process.env.STORE_MAIL_KEY = randomBytes(32).toString('hex');
    const messages: string[] = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url, request) => {
      if (String(url) !== 'https://api.resend.com/emails') throw new Error('禁止测试外呼');
      messages.push(JSON.parse(String(request?.body)).text);
      return Response.json({ id: 'test' });
    };
    try {
      await page.goto(`http://127.0.0.1:${addr.port}/?shop=${slug}`);
      await page.getByText('游客购买', { exact: true }).click();
      await page.locator('details:has(input[name=email]) [name=email]').fill('visitor@example.com');
      await page.getByRole('button', { name: '发送登录码' }).click();
      await expect(page.locator('[name=code][autocomplete=one-time-code]')).toBeVisible();
      await drainMail(db);
      const code = messages.map((v) => v.split('\n')[1]).find((v) => v?.length === 24);
      if (!code) throw new Error('未生成游客登录码');
      await page.locator('[name=code][autocomplete=one-time-code]').fill(code);
      await page.locator('details:has(input[name=code]) button[type=submit]').click();
      await page.click('#nav-account');
      await expect(page.getByText('visitor@example.com', { exact: true })).toBeVisible();
      await expect(page.locator('#password-form')).toHaveCount(0);
    } finally {
      globalThis.fetch = original;
    }
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (let i = 0; i < 6; i++) expect(await processNext(db, tenant)).toBe('done');
    expect(await balance(db, tenant, 'unearned')).toBe(0n);
    expect(await balance(db, tenant, 'sales')).toBe(1290n);
    expect(await reconcile(db, tenant)).toHaveLength(0);
    console.log('五语种移动端购买、退款、重新购买、领取、时间线及对账通过');
  } finally {
    await browser.close();
  }
} finally {
  server.close();
  await client.end();
}
