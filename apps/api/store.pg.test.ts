import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { checkPurchases } from '../../packages/finance/reconcile.ts';
import { createTenant, issueSession } from '../../packages/identity/index.ts';
import { balance, post, reconcile } from '../../packages/ledger/index.ts';
import { preflight } from '../../packages/store/checkout.ts';
import { createApp } from './app.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());

async function setup(stock = 1, amount = 200n) {
  const { tenant, buyer } = await createTenant(db, randomUUID(), 'owner@test.local', randomUUID());
  const sku = randomUUID();
  const token = await issueSession(db, tenant, buyer);
  await db.execute(sql`insert into offers values (${tenant},${sku},'数字授权',200,75,${stock})`);
  await post(db, tenant, 'topup', 'cash', `wallet:${buyer}`, amount);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const send = (path: string, input: object = {}) =>
    app.request(`/api/orders${path}`, { method: 'POST', headers, body: JSON.stringify(input) });
  const get = async () => (await app.request('/api/store', { headers })).json();
  const buy = (requestId = randomUUID(), expectedCents = '200') =>
    send('', { sku, requestId, expectedCents });
  return { tenant, buyer, sku, send, get, buy, headers };
}

it('预检无副作用，预留冻结说明和规格，支付中心与订单详情仅对本人可见', async () => {
  const f = await setup(),
    other = await setup();
  const requestId = randomUUID(),
    input = { sku: f.sku, requestId, expectedCents: '200' };
  const get = (path: string, headers = f.headers) => app.request(`/api/${path}`, { headers });
  const inspect = (headers = f.headers) =>
    app.request('/api/checkout/preflight', { method: 'POST', headers, body: JSON.stringify({ sku: f.sku }) });
  expect(await preflight(db, f, f.sku)).toMatchObject({ hasForm: false });
  await db.execute(
    sql`update offers set description='旧说明',family='套餐',variant='月度' where tenant=${f.tenant}`
  );
  expect(await (await inspect()).json()).toMatchObject({
    price: '200',
    balance: '200',
    available: 1,
    reservable: true,
    review: false,
  });
  expect(await (await inspect(other.headers)).json()).toEqual({ code: 'SOLD_OUT' });
  expect(await f.get()).toMatchObject({ offers: [{ available: 1 }], orders: [] });
  const reserve = await app.request('/api/checkout', {
    method: 'POST',
    headers: f.headers,
    body: JSON.stringify(input),
  });
  expect(reserve.status).toBe(200);
  const result = `checkout/results?id=${requestId}`;
  expect(await (await get(result)).json()).toMatchObject({ items: [{ state: 'pending', id: requestId }] });
  await db.execute(sql`update offers set description='新说明',variant='年度' where tenant=${f.tenant}`);
  const { id } = await (await f.buy(requestId)).json();
  expect(await (await get(result)).json()).toMatchObject({ items: [{ state: 'paid', orderId: id }] });
  expect(await (await get(result, other.headers)).json()).toMatchObject({ items: [] });
  expect((await get(`orders/${id}`, other.headers)).status).toBe(404);
  expect(await (await get(`orders/${id}`)).json()).toMatchObject({
    id,
    requestId,
    delivery: { copy: { description: '旧说明', variant: '月度' } },
  });
  expect((await get('checkout/results?page=-1')).status).toBe(400);
});
it('价格变化需确认，余额不足时库存、订单和资金全部回滚', async () => {
  const f = await setup(1, 199n);
  expect((await app.request('/api/store')).status).toBe(401);
  expect((await f.send('', { buyer: f.buyer })).status).toBe(400);
  expect(await (await f.buy(randomUUID(), '199')).json()).toEqual({ code: 'PRICE_CHANGED' });
  expect(await (await f.buy()).json()).toEqual({ code: 'INSUFFICIENT' });
  expect(await f.get()).toMatchObject({ balance: '199', orders: [], offers: [{ available: 1 }] });
});

it('并发重放同一订单，领取和退款只能有一个终态，跨租户不可领取', async () => {
  const f = await setup();
  const key = randomUUID();
  const results = await Promise.all(
    Array.from({ length: 12 }, async () => (await f.buy(key)).json() as Promise<{ id: string }>)
  );
  const id = results[0].id;
  expect(id).toBeTruthy();
  expect(new Set(results.map((r) => r.id)).size).toBe(1);
  expect((await f.buy(key, '201')).status).toBe(409);
  expect((await (await setup()).send(`/${id}/claim`)).status).toBe(404);
  const responses = await Promise.all(['claim', 'refund'].map((a) => f.send(`/${id}/${a}`)));
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const claimed = responses[0].ok;
  expect(await f.get()).toMatchObject({
    balance: claimed ? '0' : '200',
    orders: [{ state: claimed ? 'claimed' : 'refunded' }],
    offers: [{ available: claimed ? 0 : 1 }],
  });
  expect(await balance(db, f.tenant, 'unearned')).toBe(0n);
  expect(await reconcile(db, f.tenant)).toHaveLength(0);
});

it('不同请求争最后一件，退款重放不多退，再购领取沿用成交成本', async () => {
  const f = await setup(1, 800n);
  const results = await Promise.all(Array.from({ length: 8 }, () => f.buy()));
  expect(results.filter((r) => r.ok)).toHaveLength(1);
  const readId = async (r: Response) => ((await r.json()) as { id: string }).id;
  const id = await readId(results.filter((r) => r.ok)[0]);
  for (let i = 0; i < 2; i++) expect((await f.send(`/${id}/refund`)).status).toBe(200);
  expect(await f.get()).toMatchObject({ balance: '800', offers: [{ available: 1 }] });
  const next = await readId(await f.buy());
  await db.execute(sql`update offers set cost=130,price=300 where tenant=${f.tenant}`);
  for (let i = 0; i < 2; i++) expect((await f.send(`/${next}/claim`)).status).toBe(200);
  expect(await balance(db, f.tenant, 'cost_of_sales')).toBe(-75n);
  expect(await balance(db, f.tenant, 'sales')).toBe(200n);
  expect(await reconcile(db, f.tenant)).toHaveLength(0);
  expect(await checkPurchases(db, f.tenant)).toHaveLength(0);
  // 一笔额外的错误退款仍会借贷平衡，业务核对应单独发现。
  await post(db, f.tenant, `refund:${next}`, 'unearned', `wallet:${f.buyer}`, 200n);
  expect(await reconcile(db, f.tenant)).toHaveLength(0);
  expect(await checkPurchases(db, f.tenant)).toEqual([
    { event: `refund:${next}`, expected: null, actual: '200' },
  ]);
});
it('预留后调整成本再退回，库存按现价重估且不篡改成交成本', async () => {
  const f = await setup();
  const result = await f.buy();
  const { id } = (await result.json()) as { id: string };
  await db.execute(sql`update offers set cost=95 where tenant=${f.tenant}`);
  expect((await f.send(`/${id}/refund`)).ok).toBe(true);
  expect(await balance(db, f.tenant, 'inventory')).toBe(-20n);
  const [snapshot] = await db.execute(sql`select cost::text from purchases where id=${id}`);
  expect(snapshot.cost).toBe('75');
});

it('紧急暂停只阻断新交易，重试和存量退款不受影响，旧版本操作不能覆盖新状态', async () => {
  const f = await setup(2, 500n);
  const key = randomUUID();
  const { id } = (await (await f.buy(key)).json()) as { id: string };
  const update = (paused: boolean, version: number) =>
    app.request('/api/manage/trading', {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify({ paused, version, reason: '检查' }),
    });
  const control = (mode: string, delivery: number) =>
    app.request('/api/manage/controls', {
      method: 'POST',
      headers: f.headers,
      body: JSON.stringify({ mode, delivery, version: 0, reason: '演练' }),
    });
  expect((await control('hold_delivery', 0)).status).toBe(200);
  expect(await (await f.send(`/${id}/claim`)).json()).toMatchObject({ code: 'PAUSED' });
  expect((await control('normal', 0)).status).toBe(409);
  expect((await control('normal', 1)).status).toBe(200);
  const results = await Promise.all([update(true, 0), update(true, 0)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await (await f.buy()).json()).toEqual({ code: 'PAUSED' });
  expect(await (await f.buy(key)).json()).toMatchObject({ id });
  expect((await f.send(`/${id}/refund`)).status).toBe(200);
  expect(await f.get()).toMatchObject({ balance: '500', offers: [{ available: 2 }] });
  expect((await update(false, 1)).status).toBe(200);
  expect((await f.buy()).status).toBe(200);
});
