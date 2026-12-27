import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { acceptWalletRefund } from '../finance/refund-routing.ts';
import { reverse } from '../finance/reversals.ts';
import { issueSession } from '../identity/index.ts';
import { post } from '../ledger/index.ts';
import { openCheckout } from '../store/checkout.ts';
import { buy, finish } from '../store/index.ts';
import { preparePayment, receive } from '../store/tenders.ts';
import { inbox } from './notifications.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 4 });
const db = drizzle(client),
  app = createApp(db);
afterAll(() => client.end());

function asUser(token: string) {
  return (path: string, body?: object) =>
    app.request(`/api/manage/desk/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
}
async function setup() {
  const tenant = randomUUID(),
    actor = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID();
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,role,email,password_hash) values
   (${tenant},${actor},'admin','desk@example.org','-'),(${tenant},${buyer},'member','shopper@example.org','-')`;
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'授权测试',500,210,1)`;
  await post(db, tenant, 'opening', 'cash', `wallet:${buyer}`, 900n);
  await post(db, tenant, 'stock', 'inventory', 'equity', 210n);
  const admin = asUser(await issueSession(db, tenant, actor)),
    member = asUser(await issueSession(db, tenant, buyer));
  return { tenant, actor, buyer, sku, admin, member };
}

it('工作台只呈现本店数据，按入账确认收入，撤销收入后保留销售成本', async () => {
  const { tenant, actor, buyer, sku, admin, member } = await setup(),
    other = await setup();
  const order = await buy(db, { tenant, buyer }, { requestId: randomUUID(), sku, expectedCents: '500' });
  const path = `orders/${order.id}`;
  for (const endpoint of [path, 'summary', 'customers', 'issues', `customers/${buyer}`]) {
    expect((await member(endpoint)).status).toBe(403);
  }
  expect((await other.admin(path)).status).toBe(404);
  expect((await other.admin(`customers/${buyer}`)).status).toBe(404);
  expect(await (await admin('summary')).json()).toMatchObject({
    store: { wallets: '400', unearned: '500', stock: '0', orders: 1, delivered: false },
    week: { sales: '0', profit: '0' },
  });
  expect(await (await admin(path)).json()).toMatchObject({
    order: { price: '500', wallet: '500', external: '0' },
    entries: [{ contribution: '0' }],
  });
  await finish(db, { tenant, buyer }, order.id, 'claimed');
  expect(await (await admin('summary')).json()).toMatchObject({
    store: { unearned: '0', delivered: true },
    week: { sales: '500', cost: '210', profit: '290' },
  });
  const sale = await (await admin(path)).json();
  expect(sale).toMatchObject({
    entries: expect.arrayContaining([
      expect.objectContaining({ event: `sale:${order.id}`, contribution: '290' }),
    ]),
  });
  await reverse(db, { tenant, buyer: actor }, order.id, '测试撤销');
  expect(await (await admin(path)).json()).toMatchObject({
    order: { state: 'revoked' },
    entries: expect.arrayContaining([expect.objectContaining({ contribution: '-210' })]),
  });
  expect(await (await admin(`customers/${buyer}`)).json()).toMatchObject({
    profile: { wallet: '900' },
    summary: { orders: 1, spent: '0', returns: 1, contribution: '-210' },
  });
});

it('客户标签和异常处理使用独立版本，重复提交不能覆盖他人记录或消除待办', async () => {
  const { tenant, buyer, sku, admin, member } = await setup();
  const path = `customers/${buyer}`;
  const note = { tag: '复购', note: '下次沟通确认规格', revision: 0 };
  expect((await member(path, note)).status).toBe(403);
  expect((await admin(path, note)).status).toBe(200);
  expect((await admin(path, note)).status).toBe(409);
  const customers = await (await admin(`customers?q=${encodeURIComponent(note.tag)}`)).json();
  expect(customers).toMatchObject({ items: [{ buyer, tag: note.tag }] });
  expect(JSON.stringify(customers)).not.toContain('shopper@example.org');
  const order = await buy(db, { tenant, buyer }, { requestId: randomUUID(), sku, expectedCents: '500' });
  const missing = { kind: 'inventory', ref: sku, revision: 0, action: 'take', note: '已联系供应商' };
  expect((await member('issues', missing)).status).toBe(403);
  expect((await admin('issues', { ...missing, ref: randomUUID() })).status).toBe(409);
  const writes = await Promise.all([admin('issues', missing), admin('issues', missing)]);
  expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await (await admin('issues?kind=inventory')).json()).toMatchObject({
    items: [{ revision: 1, ref: sku, action: 'take', note: missing.note }],
  });
  await finish(db, { tenant, buyer }, order.id, 'refunded');
  expect(await (await admin('issues?kind=inventory')).json()).toMatchObject({ items: [] });
  expect((await admin('issues', { ...missing, revision: 1 })).status).toBe(409);
  expect(await (await admin(`history?kind=inventory&ref=${sku}`)).json()).toMatchObject({
    items: [{ revision: 1, note: missing.note }],
  });
});

it('财务与审计只读，运营可维护客户，岗位撤销后旧会话即时失效', async () => {
  const { tenant, actor, buyer, member } = await setup();
  const note = { tag: '测试', note: '核对岗位', revision: 0 };
  const profile = `customers/${buyer}`;
  for (const duty of ['finance', 'audit', 'operations']) {
    await client`insert into staff_assignments(tenant,buyer,issuer,duty,accepted_at) values(${tenant},${buyer},${actor},${duty},now())`;
    expect((await member('summary')).status).toBe(200);
    expect((await member('customers')).status).toBe(duty === 'operations' ? 200 : 403);
    expect((await member(profile)).status).toBe(duty === 'operations' ? 200 : 403);
    expect((await member(profile, note)).status).toBe(duty === 'operations' ? 200 : 403);
    await client`update staff_assignments set revoked_at=now(),revoked_by=${actor} where tenant=${tenant} and buyer=${buyer} and revoked_at is null`;
    expect((await member('summary')).status).toBe(403);
  }
});

it('收银台关联实收、重复渠道到账和退款去向分别跟踪，待办与买家提醒同步退出', async () => {
  const { tenant, buyer, sku, admin } = await setup();
  const actor = { tenant, buyer },
    requestId = randomUUID();
  await openCheckout(db, actor, { sku, requestId, expectedCents: '500' });
  const applied = await preparePayment(db, actor, requestId, { provider: 'alipay', cents: '500' });
  const late = await preparePayment(db, actor, requestId, { provider: 'stripe', cents: '500' });
  const first = randomUUID(),
    second = randomUUID();
  await db.transaction((tx) =>
    receive(tx, 'alipay', { ...actor, id: first, request_id: applied.requestId, cents: '500' })
  );
  await db.transaction((tx) =>
    receive(tx, 'stripe', { ...actor, id: second, request_id: late.requestId, cents: '500' })
  );
  const [{ id }] = await client`select id from purchases where tenant=${tenant} and buyer=${buyer}`;
  const funds = await (await admin(`orders/${id}`)).json();
  expect(funds).toMatchObject({
    order: { provider: 'alipay', receipt: first, external: '500', wallet: '0' },
  });
  expect(JSON.stringify(funds)).not.toContain(second);
  const queue = async () => (await admin('issues?kind=funding')).json();
  const messages = async () =>
    (await inbox(db, actor, { page: 1, unread: '0' })).items.filter((row) => row.kind === 'payment');
  expect(await queue()).toMatchObject({ items: [{ receipt: second, provider: 'stripe', purchase: null }] });
  expect(await messages()).toMatchObject([{ purchase: null, cents: '500' }]);
  expect(await acceptWalletRefund(db, actor, late.requestId)).toBe(true);
  expect(await queue()).toMatchObject({ items: [] });
  expect(await messages()).toHaveLength(0);
  await finish(db, actor, id, 'refunded');
  expect(await queue()).toMatchObject({ items: [{ receipt: first, provider: 'alipay', purchase: id }] });
  expect(await messages()).toMatchObject([{ purchase: id, cents: '500' }]);
  expect(await acceptWalletRefund(db, actor, applied.requestId)).toBe(true);
  expect(await (await admin(`orders/${id}`)).json()).toMatchObject({
    order: { returnState: 'wallet' },
    entries: expect.arrayContaining([
      expect.objectContaining({ event: `route_hold:${applied.requestId}` }),
      expect.objectContaining({ event: `route_release:${applied.requestId}` }),
    ]),
  });
});
