import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createTenant, issueSession } from '../../packages/identity/index.ts';
import { reconcile } from '../../packages/ledger/index.ts';
import { createApp } from './app.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要测试库');
const client = postgres(process.env.ACCT_TEST_URL);
afterAll(() => client.end());
const db = drizzle(client);
const app = createApp(db);
const api =
  (token: string) =>
  (path: string, body?: object, method = body ? 'POST' : 'GET') =>
    app.request(`/api/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
it('管理员制券、用户并发核销、卡密预留退款、再购领取与版本检查', async () => {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'admin@example.org', randomUUID());
  const admin = api(await issueSession(db, tenant, buyer));
  const email = 'member@example.org';
  const login = await admin('auth/register', { slug, email, password: randomUUID() });
  const user = api(((await login.json()) as { token: string }).token);
  expect((await user('vouchers', { cents: '100' })).status).toBe(403);
  expect((await user('agents', { email })).status).toBe(403);
  expect((await admin('agents', { email })).status).toBe(200);
  expect(await (await user('auth/me')).json()).toMatchObject({ role: 'agent' });
  const voucher = (await (await admin('vouchers', { cents: '100' })).json()) as { code: string };
  const res = await Promise.all(Array.from({ length: 6 }, () => user('redeem', voucher)));
  expect(res.every((r) => r.ok)).toBe(true);
  expect((await admin('redeem', voucher)).status).toBe(409);
  expect(await (await user('store')).json()).toMatchObject({ balance: '100' });
  const item = { title: '测试卡', price: '100', cost: '70', available: 1 };
  const codes = [randomUUID()];
  const { sku } = (await (await admin('offers', { ...item, codes })).json()) as { sku: string };
  expect(sku).toBeTruthy();
  expect((await admin(`offers/${sku}/cards`, { codes: [randomUUID(), ...codes] })).status).toBe(409);
  async function buy() {
    const result = await user('orders', { sku, requestId: randomUUID(), expectedCents: '100' });
    expect(result.status).toBe(200);
    return ((await result.json()) as { id: string }).id;
  }
  const first = await buy();
  expect((await user(`orders/${first}/card`)).status).toBe(404);
  expect((await admin(`offers/${sku}`, { ...item, version: 1 }, 'PATCH')).status).toBe(409);
  expect((await user(`orders/${first}/refund`, {})).ok).toBe(true);
  const second = await buy();
  expect((await user(`orders/${second}/claim`, {})).ok).toBe(true);
  expect((await admin(`orders/${second}/card`)).status).toBe(404);
  expect(await (await user(`orders/${second}/card`)).json()).toEqual({ code: codes[0] });
  expect(await (await user('store')).json()).toMatchObject({ balance: '0', offers: [{ available: 0 }] });
  expect(await reconcile(db, tenant)).toHaveLength(0);
});
it('优惠码限额原子占用、错误价格回滚、退款归还与历史查单', async () => {
  const { tenant, buyer } = await createTenant(db, randomUUID(), 'shop@example.org', randomUUID());
  const admin = api(await issueSession(db, tenant, buyer));
  const { sku } = (await (
    await admin('offers', { title: '测试商品', price: '800', cost: '600', available: 8 })
  ).json()) as { sku: string };
  await admin('redeem', (await (await admin('vouchers', { cents: '3000' })).json()) as object);
  const coupon = 'NEW100';
  expect((await admin('coupons', { code: coupon, cents: '100', limit: 1, days: 3 })).ok).toBe(true);
  expect(await (await admin('quote', { sku, coupon })).json()).toEqual({
    price: '700',
    collector: null,
    pricing: { retail: '800', kind: 'retail', premium: '0', discount: '100' },
  });
  const buy = (expectedCents = '700') =>
    admin('orders', { sku, requestId: randomUUID(), coupon, expectedCents });
  expect((await buy('800')).status).toBe(409);
  const attempts = await Promise.all(Array.from({ length: 4 }, () => buy()));
  expect(attempts.filter((r) => r.ok)).toHaveLength(1);
  const { id } = (await attempts.filter((r) => r.ok)[0].json()) as { id: string };
  expect(await (await admin('orders?q=测试')).json()).toMatchObject({
    more: false,
    orders: [{ id, price: '700' }],
  });
  expect((await admin(`orders/${id}/refund`, {})).ok).toBe(true);
  expect((await buy()).ok).toBe(true);
  expect(await (await admin('store')).json()).toMatchObject({ balance: '2300' });
});

it('普通零售阻止低于成本建品，失败不产生库存或凭证', async () => {
  const { tenant, buyer } = await createTenant(db, randomUUID(), 'admin@test.local', randomUUID());
  const admin = api(await issueSession(db, tenant, buyer));
  const result = await admin('offers', { title: '亏损单', price: '99', cost: '100', available: 1 });
  expect(result.status).toBe(409);
  expect(await result.json()).toEqual({ code: 'BELOW_COST' });
  expect(await db.execute(sql`select sku from offers where tenant=${tenant}`)).toHaveLength(0);
  expect(await reconcile(db, tenant)).toHaveLength(0);
});
