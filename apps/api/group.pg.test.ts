import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { expireGroups } from '../../packages/group/index.ts';
import { createTenant, issueSession } from '../../packages/identity/index.ts';
import { balance, reconcile } from '../../packages/ledger/index.ts';
import { createApp } from './app.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());

function user(token: string) {
  return (path: string, data?: object) =>
    app.request(`/api/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
}
async function setup(card: boolean, goal: number) {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'admin@test.local', randomUUID());
  const admin = user(await issueSession(db, tenant, buyer));
  async function member() {
    const email = `${randomUUID()}@test.local`;
    const result = await admin('auth/register', { slug, email, password: randomUUID() });
    const api = user(((await result.json()) as { token: string }).token);
    const voucher = await admin('vouchers', { cents: '300' });
    expect((await api('redeem', (await voucher.json()) as object)).ok).toBe(true);
    return api;
  }
  const offer = await admin('offers', {
    title: '拼团测试商品',
    price: '200',
    cost: '80',
    available: 3,
    codes: card ? [randomUUID(), randomUUID(), randomUUID()] : undefined,
  });
  const { sku } = (await offer.json()) as { sku: string };
  const input = { sku, price: '150', goal, deadline: new Date(Date.now() + 3600000).toISOString() };
  expect((await admin('groups', { ...input, price: '70' })).status).toBe(409);
  const result = await admin('groups', input);
  expect(result.status).toBe(200);
  const { id } = (await result.json()) as { id: string };
  const join = (api: ReturnType<typeof user>, expectedCents = '150') =>
    api(`groups/${id}/join`, { expectedCents });
  return { tenant, member, admin, join, input, id };
}

it('拼团锁定团价，重复参团只扣款一次，最后名额不会超卖，成团后才能领取卡密', async () => {
  const { member, admin, tenant, join, input } = await setup(true, 2);
  const [a, b, c] = await Promise.all([member(), member(), member()]);
  expect((await a('groups', input)).status).toBe(403);
  expect((await join(admin)).status).toBe(403);
  expect((await join(a, '100')).status).toBe(409);
  const duplicates = await Promise.all(
    Array.from({ length: 5 }, async () => (await (await join(a)).json()) as { id: string })
  );
  const id = duplicates[0].id;
  expect(id).toBeTruthy();
  expect(new Set(duplicates.map((row) => row.id)).size).toBe(1);
  expect(await (await a('orders')).json()).toMatchObject({ orders: [{ state: 'forming' }] });
  expect((await a(`orders/${id}/claim`, {})).status).toBe(409);
  expect((await a(`orders/${id}/refund`, {})).status).toBe(409);
  expect((await a(`orders/${id}/card`)).status).toBe(404);
  expect((await Promise.all([join(b), join(c)])).map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await (await join(a)).json()).toEqual({ id });
  expect((await a(`orders/${id}/refund`, {})).status).toBe(409);
  expect((await a(`orders/${id}/claim`, {})).status).toBe(200);
  expect((await a(`orders/${id}/card`)).status).toBe(200);
  expect(await (await a('store')).json()).toMatchObject({ balance: '150', offers: [{ available: 1 }] });
  expect(await balance(db, tenant, 'sales')).toBe(150n);
  expect(await balance(db, tenant, 'unearned')).toBe(150n);
  expect(await reconcile(db, tenant)).toEqual([]);
});

it('同团不同买家独立提交，重复参团不覆盖首次答案', async () => {
  const { input, id, admin, member } = await setup(false, 2);
  const config = {
    revision: 0,
    days: 5,
    fields: [{ kind: 'text', label: '授权名', required: true, limit: 80, options: [] }],
  };
  expect((await admin(`manage/forms/${input.sku}`, config)).status).toBe(200);
  const a = await member(),
    b = await member();
  const path = `groups/${id}/join`;
  expect(await (await a('groups')).json()).toMatchObject({ items: [{ form: { ...config, revision: 1 } }] });
  expect(await (await a(path, { expectedCents: '150' })).json()).toEqual({ code: 'STALE' });
  const cmd = (name: string) => ({ expectedCents: '150', form: { revision: 1, values: [name] } });
  const first = (await (await a(path, cmd('甲'))).json()) as { id: string };
  expect(await (await a(path, cmd('乙'))).json()).toEqual({ code: 'REQUEST_CHANGED' });
  const second = (await (await b(path, cmd('乙'))).json()) as { id: string };
  expect(await (await a(path, cmd('甲'))).json()).toEqual(first);
  for (const [order, value] of [
    [first.id, '甲'],
    [second.id, '乙'],
  ]) {
    expect(await (await admin(`manage/orders/${order}/answers`, { reveal: true })).json()).toMatchObject({
      items: [{ value }],
    });
  }
});

it('未成团逾期不可补位，并发流团恢复全部余额与库存', async () => {
  const { member, tenant, join, id } = await setup(false, 3);
  const [a, b, c] = await Promise.all([member(), member(), member()]);
  for (const u of [a, b]) expect((await join(u)).status).toBe(200);
  await db.execute(
    sql`update group_sales set deadline=now()-interval '1 minute' where tenant=${tenant} and id=${id}`
  );
  expect((await join(c)).status).toBe(409);
  await Promise.all([expireGroups(db), expireGroups(db)]);
  for (const u of [a, b]) {
    expect(await (await u('store')).json()).toMatchObject({ balance: '300', offers: [{ available: 3 }] });
    expect(await (await u('orders')).json()).toMatchObject({ orders: [{ state: 'refunded' }] });
  }
  expect(await balance(db, tenant, 'unearned')).toBe(0n);
  expect(await reconcile(db, tenant)).toEqual([]);
});
