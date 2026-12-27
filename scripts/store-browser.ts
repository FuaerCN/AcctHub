import { once } from 'node:events';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { chromium, expect } from '@playwright/test';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { createApp } from '../apps/api/app.ts';
import { processNext } from '../packages/jobs/timeline.ts';
import { balance, reconcile } from '../packages/ledger/index.ts';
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
  const { tenant, token } = await fixture(db);
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.setDefaultTimeout(6000);
    await page.goto(`http://127.0.0.1:${addr.port}/`);
    for (const lang of ['en', 'ko', 'ja', 'zh-TW', 'zh-CN']) {
      await page.locator('select').selectOption(lang);
      await expect(page.locator('html')).toHaveAttribute('lang', lang);
    }
    await page.fill('#token', token);
    await page.getByRole('button', { name: '进入商店' }).click();
    for (const name of ['购买', '申请退款', '购买', '领取授权']) {
      await page.getByRole('button', { name, exact: true }).click();
      await page.getByRole('dialog').getByRole('button', { name, exact: true }).click();
      await expect(page.getByRole('dialog')).toHaveCount(0);
    }
    await expect(page.getByText('复制授权编号')).toBeVisible();
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    for (let i = 0; i < 4; i++) expect(await processNext(db, tenant)).toBe('done');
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
