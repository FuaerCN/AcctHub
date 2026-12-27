import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { startDemo } from './demo-checkout.ts';

if (process.env.NODE_ENV === 'production') throw new Error('生产环境禁止运行本地收银台');
const docker = (...args: string[]) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const password = randomBytes(24).toString('hex'),
  runtime = randomBytes(32).toString('hex');
const id = docker(
  'run',
  '--rm',
  '--pull=never',
  '-d',
  '--tmpfs',
  '/var/lib/postgresql/data',
  '-p',
  '127.0.0.1::5432',
  '-e',
  `POSTGRES_PASSWORD=${password}`,
  '-e',
  'POSTGRES_DB=accthub_demo',
  'postgres:16-alpine'
);
try {
  const port = docker('port', id, '5432/tcp').split(':').at(-1);
  for (let i = 0; i < 60; i++) {
    await delay(500);
    try {
      docker('exec', id, 'pg_isready', '-h', '127.0.0.1', '-U', 'postgres', '-d', 'accthub_demo');
      break;
    } catch {
      if (i === 59) throw new Error('临时演示库启动超时');
    }
  }
  execFileSync(process.execPath, ['scripts/pg-migrate.mjs'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      DATABASE_URL: `postgres://postgres:${password}@127.0.0.1:${port}/accthub_demo`,
      STORE_RUNTIME_PASSWORD: runtime,
    },
  });
  process.env.NODE_ENV = 'development';
  process.env.DEMO_DATABASE_URL = `postgres://accthub_runtime:${runtime}@127.0.0.1:${port}/accthub_demo`;
  const demo = await startDemo();
  try {
    const { LOCALAPPDATA, PLAYWRIGHT_BROWSERS_PATH } = process.env;
    if (
      LOCALAPPDATA &&
      PLAYWRIGHT_BROWSERS_PATH &&
      PLAYWRIGHT_BROWSERS_PATH !== '0' &&
      !existsSync(PLAYWRIGHT_BROWSERS_PATH) &&
      existsSync(`${LOCALAPPDATA}/ms-playwright`)
    )
      process.env.PLAYWRIGHT_BROWSERS_PATH = `${LOCALAPPDATA}/ms-playwright`;
    const { chromium, expect } = await import('@playwright/test');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
      page.setDefaultTimeout(7000);
      const post = (url: string, form: Record<string, string>) =>
        page.request.post(url, { headers: { Origin: demo.origin }, form, maxRedirects: 0 });
      await page.goto(demo.origin);
      await expect(page.locator('#balance')).toHaveText('¥0.00');
      const requestId = await page.locator('input[name=requestId]').inputValue();
      await page.getByRole('button', { name: '创建支付单' }).click();
      await expect(page.getByText('待支付', { exact: true })).toBeVisible();
      const order = page.url();
      const repeated = await post(`${demo.origin}/orders`, { requestId, amount: '12.90' });
      expect(repeated.status()).toBe(303);
      expect(repeated.headers().location).toBe(new URL(order).pathname);
      expect((await post(`${demo.origin}/orders`, { requestId, amount: '15.00' })).status()).toBe(409);
      await page.getByRole('button', { name: '模拟支付成功' }).click();
      await expect(page.getByText('已到账', { exact: true })).toBeVisible();
      const repeatedPayment = await Promise.all([
        post(order, { decision: 'pay' }),
        post(order, { decision: 'pay' }),
      ]);
      expect(repeatedPayment.map((r) => r.status())).toEqual([303, 303]);
      expect((await post(order, { decision: 'cancel' })).status()).toBe(409);
      await page.reload();
      await expect(page.locator('#balance')).toHaveText('¥12.90');
      await expect(page.locator('#audit')).toHaveText('对账差异 0 项');
      await page.getByRole('link', { name: '返回钱包' }).click();
      await page.getByLabel('充值金额（元）').fill('99.99');
      await page.getByRole('button', { name: '创建支付单' }).click();
      await page.getByRole('button', { name: '取消支付' }).click();
      await expect(page.getByText('已取消', { exact: true })).toBeVisible();
      expect((await post(page.url(), { decision: 'cancel' })).status()).toBe(303);
      expect((await post(page.url(), { decision: 'pay' })).status()).toBe(409);
      await page.reload();
      await expect(page.locator('#balance')).toHaveText('¥12.90');
      await expect(page.locator('#audit')).toHaveText('对账差异 0 项');
      console.info('模拟收银台浏览器回归通过，成功、取消、重复请求与对账均符合预期');
    } finally {
      await browser.close();
    }
  } finally {
    await demo.close();
  }
} finally {
  docker('rm', '-f', id);
}
