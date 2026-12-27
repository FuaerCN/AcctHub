import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createTenant, issueSession } from '../../packages/identity/index.ts';
import { balance, reconcile } from '../../packages/ledger/index.ts';
import { createApp } from './app.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());

function api(token: string) {
  return (path: string, data?: object) =>
    app.request(`/api/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
}
async function setup() {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'admin@test.local', randomUUID());
  const admin = api(await issueSession(db, tenant, buyer));
  const login = await admin('auth/register', { slug, email: 'user@test.local', password: randomUUID() });
  const user = api(((await login.json()) as { token: string }).token);
  const code = randomUUID();
  const item = async (title: string, price: string, cost: string, codes?: string[]) => {
    const response = await admin('offers', { title, price, cost, available: 1, codes });
    expect(response.status).toBe(200);
    return ((await response.json()) as { sku: string }).sku;
  };
  const skus = [await item('授权', '200', '100'), await item('卡密', '400', '100', [code])];
  const input = { title: '双件组合', price: '301', skus };
  expect((await user('bundles', input)).status).toBe(403);
  expect((await admin('bundles', { ...input, skus: [skus[0], skus[0]] })).status).toBe(400);
  expect((await admin('bundles', { ...input, price: '199' })).status).toBe(409);
  const response = await admin('bundles', input);
  expect(response.status).toBe(200);
  const { sku } = (await response.json()) as { sku: string };
  async function fund(cents: string) {
    const voucher = await admin('vouchers', { cents });
    expect((await user('redeem', (await voucher.json()) as object)).ok).toBe(true);
  }
  const requestId = randomUUID();
  const buy = (expectedCents = '301') => user(`bundles/${sku}/buy`, { requestId, expectedCents });
  return { tenant, admin, user, buy, fund, requestId, skus, code };
}

it('套购中途余额不足整笔回滚，并发重试仅扣一次，尾差归属固定且子单独立交付', async () => {
  const { tenant, user, admin, fund, buy, requestId, code } = await setup();
  await fund('300');
  expect(await (await buy()).json()).toEqual({ code: 'INSUFFICIENT' });
  expect(await (await user('store')).json()).toMatchObject({
    balance: '300',
    orders: [],
    offers: [{ available: 1 }, { available: 1 }],
  });
  expect((await db.execute(sql`select 1 from bundle_sales where tenant=${tenant}`)).length).toBe(0);
  await fund('1');
  const results = await Promise.all(Array.from({ length: 6 }, () => buy()));
  expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200, 200]);
  const items = await Promise.all(
    results.map(
      (r) => r.json() as Promise<{ id: string; orders: { title: string; id: string; price: string }[] }>
    )
  );
  const sale = items[0];
  for (const item of items) expect(item).toEqual(sale);
  expect(sale.orders).toHaveLength(2);
  expect(sale.orders).toContainEqual({ title: '授权', price: '125', id: expect.any(String) });
  const card = sale.orders.find((o) => o.title === '卡密');
  expect(card?.price).toBe('176');
  expect(await (await user(`orders/${card?.id}/card`)).json()).toEqual({ code });
  expect(await (await user(`bundles/receipts/${requestId}`)).json()).toEqual(sale);
  expect((await admin(`bundles/receipts/${requestId}`)).status).toBe(404);
  expect(await (await buy('302')).json()).toEqual({ code: 'REQUEST_CHANGED' });
  expect(await balance(db, tenant, 'sales')).toBe(301n);
  expect(await balance(db, tenant, 'unearned')).toBe(0n);
  expect(await reconcile(db, tenant)).toEqual([]);
});

it('任一子商品下架即隐藏套餐并拒绝成交', async () => {
  const { tenant, user, fund, buy, skus } = await setup();
  await fund('301');
  expect(await (await user('bundles')).json()).toMatchObject({ items: [{ available: true, price: '301' }] });
  await db.execute(sql`update offers set published=false where tenant=${tenant} and sku=${skus[0]}`);
  expect(await (await user('bundles')).json()).toEqual({ items: [] });
  expect(await (await buy()).json()).toEqual({ code: 'SOLD_OUT' });
  expect(await (await user('store')).json()).toMatchObject({ balance: '301', orders: [] });
});
