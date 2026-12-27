import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createTenant, issueSession } from '../../packages/identity/index.ts';
import { balance, post, reconcile } from '../../packages/ledger/index.ts';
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
async function setup(options: { published?: boolean; codes?: string[] } = {}) {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'admin@test.local', randomUUID());
  const admin = api(await issueSession(db, tenant, buyer));
  async function member() {
    const id = randomUUID();
    await db.execute(
      sql`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${id},${`${id}@test.local`},'disabled')`
    );
    await post(db, tenant, `seed:${id}`, 'cash', `wallet:${id}`, 1000n);
    return api(await issueSession(db, tenant, id));
  }
  const user = await member();
  const offer = await admin('offers', {
    title: '限定数字商品',
    price: '200',
    cost: '100',
    available: options.codes?.length ?? 8,
    ...options,
  });
  const { sku } = (await offer.json()) as { sku: string };
  const set = (data: object) => admin('pricing', { sku, version: 1, ...data });
  const buy = (rule: string, extra: object = {}) =>
    user('pricing/checkout', { rule, requestId: randomUUID(), quantity: 1, expectedCents: '200', ...extra });
  return { tenant, slug, sku, admin, user, set, buy, member };
}

it('口令商品由草稿发布，不在公开及普通商店展示，验证口令才能交易', async () => {
  const { tenant, slug, sku, user, set, buy } = await setup({ published: false });
  const { id, pass } = (await (await set({ mode: 'secret' })).json()) as { id: string; pass: string };
  expect(pass).toHaveLength(48);
  expect((await user('pricing/unlock', { pass })).status).toBe(409);
  await db.execute(sql`update offers set published=true where tenant=${tenant} and sku=${sku}`);
  expect(await (await user(`shops/${slug}`)).json()).toMatchObject({ offers: [] });
  expect(await (await user('store')).json()).toMatchObject({ offers: [] });
  expect(await (await user('pricing')).json()).toEqual({ items: [] });
  expect((await user('orders', { sku, expectedCents: '200', requestId: randomUUID() })).status).toBe(409);
  expect((await buy(id)).status).toBe(409);
  expect(await (await user('pricing/unlock', { pass })).json()).toMatchObject({ items: [{ id }] });
  expect((await buy(id, { pass })).status).toBe(200);
});

it('限时价格和剩余名额在事务内复核，最后一份只交付一次', async () => {
  const { user, set, member, tenant } = await setup();
  const { id } = (await (
    await set({
      mode: 'flash',
      price: '120',
      quota: 1,
      starts: new Date(Date.now() - 60000).toISOString(),
      ends: new Date(Date.now() + 60000).toISOString(),
    })
  ).json()) as { id: string };
  const second = await member();
  const attempts = await Promise.all(
    [user, second].map((run) =>
      run('pricing/checkout', { rule: id, requestId: randomUUID(), quantity: 1, expectedCents: '120' })
    )
  );
  expect(attempts.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await balance(db, tenant, 'sales')).toBe(120n);
  expect(await reconcile(db, tenant)).toEqual([]);
});

it('阶梯批发整批扣款，重放绑定数量和总价，余额不足时无半单', async () => {
  const { set, buy, user, tenant } = await setup();
  const { id } = (await (
    await set({
      mode: 'bulk',
      tiers: [
        { quantity: 2, price: '180' },
        { quantity: 4, price: '160' },
      ],
    })
  ).json()) as { id: string };
  expect(await (await buy(id, { quantity: 7, expectedCents: '1120' })).json()).toEqual({
    code: 'INSUFFICIENT',
  });
  const cmd = { requestId: randomUUID(), quantity: 4, expectedCents: '640' };
  const first = (await (await buy(id, cmd)).json()) as { orders: string[] };
  expect(first.orders).toHaveLength(4);
  expect(await (await buy(id, cmd)).json()).toEqual(first);
  expect(await (await buy(id, { ...cmd, quantity: 3 })).json()).toEqual({ code: 'REQUEST_CHANGED' });
  expect(await (await buy(id, { ...cmd, expectedCents: '639' })).json()).toEqual({ code: 'REQUEST_CHANGED' });
  expect(await (await user('store')).json()).toMatchObject({ balance: '360' });
  expect(await balance(db, tenant, 'sales')).toBe(640n);
});

it('指定编号只交付对应卡密，重放不能换号', async () => {
  const codes = [randomUUID(), randomUUID()];
  const { user, set, buy } = await setup({ codes });
  const { id } = (await (await set({ mode: 'pick' })).json()) as { id: string };
  const { items } = (await (await user('pricing')).json()) as { items: { choices: string[] }[] };
  const [a, b] = items[0].choices;
  const requestId = randomUUID();
  const sale = (await (await buy(id, { requestId, selection: b })).json()) as { orders: string[] };
  expect(await (await user(`orders/${sale.orders[0]}/card`)).json()).toEqual({ code: codes[1] });
  expect(await (await buy(id, { requestId, selection: a })).json()).toEqual({ code: 'REQUEST_CHANGED' });
  expect((await buy(id, { selection: b })).status).toBe(409);
});

it('选号标签和加价绑定可售库存，服务端核价，旧规则无法重用', async () => {
  const { tenant, sku, buy, set, user } = await setup({ codes: [randomUUID(), randomUUID()] });
  const [choice] = await db.execute<{ id: string }>(
    sql`select id::text from stock_cards where tenant=${tenant} and sku=${sku} order by id limit 1`
  );
  const { id } = (await (
    await set({ mode: 'pick', premiums: { [choice.id]: { label: 'VIP', extra: '30' } } })
  ).json()) as { id: string };
  expect((await buy(id, { selection: choice.id })).status).toBe(409);
  expect((await buy(id, { selection: choice.id, expectedCents: '230' })).status).toBe(200);
  expect(await (await user('store')).json()).toMatchObject({ balance: '770' });
  expect(await balance(db, tenant, 'sales')).toBe(230n);
});
