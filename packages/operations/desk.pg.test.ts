import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { tenantDatabase, withTenant, withVisit } from '../database/scope.ts';
import { acceptWalletRefund } from '../finance/refund-routing.ts';
import { reverse } from '../finance/reversals.ts';
import { issueSession } from '../identity/index.ts';
import { processNext } from '../jobs/timeline.ts';
import { post } from '../ledger/index.ts';
import { cancelCheckout, openCheckout } from '../store/checkout.ts';
import { buy, finish } from '../store/index.ts';
import { preparePayment, receive } from '../store/tenders.ts';
import { submit } from '../support/index.ts';
import { inbox } from './notifications.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 4 });
const db = drizzle(client),
  app = createApp(db);
afterAll(() => client.end());

function asUser(token: string, scope: 'desk' | 'hooks' = 'desk') {
  return (path: string, body?: object) =>
    app.request(`/api/manage/${scope}/${path}`, {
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
  for (const endpoint of [path, 'summary', 'analysis', 'customers', 'issues', `customers/${buyer}`]) {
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
  expect(await (await admin('analysis')).json()).toMatchObject({
    total: {
      started: 1,
      paid: 1,
      claimed: 1,
      retained: 0,
      sales: '0',
      refunds: '500',
      cost: '210',
      profit: '-210',
    },
  });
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
    expect((await member('analysis')).status).toBe(200);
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
  expect(await queue()).toMatchObject({
    items: [
      { receipt: second, provider: 'stripe', purchase: null, reason: 'unallocated', sku, amount: '500' },
    ],
  });
  expect(await messages()).toMatchObject([{ purchase: null, cents: '500' }]);
  expect(await acceptWalletRefund(db, actor, late.requestId)).toBe(true);
  expect(await queue()).toMatchObject({ items: [] });
  expect(await messages()).toHaveLength(0);
  await finish(db, actor, id, 'refunded');
  expect(await queue()).toMatchObject({
    items: [{ receipt: first, provider: 'alipay', purchase: id, reason: 'funding', sku, amount: '500' }],
  });
  expect(await (await admin('analysis')).json()).toMatchObject({
    total: {
      started: 1,
      paid: 1,
      claimed: 0,
      retained: 0,
      sales: '0',
      refunds: '500',
      cost: '0',
      profit: '0',
    },
  });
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

it('按发起统计未成交和直接购买，多层分佣、补偿和跨批次换卡只入一次，按首发批次归属', async () => {
  const { tenant, buyer, actor, admin, sku } = await setup();
  const other = await setup();
  const user = { tenant, buyer },
    owner = { tenant, buyer: actor, role: 'admin' };
  const requestId = randomUUID();
  await openCheckout(db, user, { requestId, sku, expectedCents: '500' });
  await cancelCheckout(db, user, requestId);
  const first = randomUUID(),
    second = randomUUID(),
    cards = randomUUID(),
    a = randomUUID(),
    b = randomUUID();
  await client`insert into accounts(tenant,buyer,role,email,password_hash) values
  (${tenant},${a},'agent','first@example.org','-'),(${tenant},${b},'agent','second@example.org','-')`;
  await client`insert into agent_relations(tenant,buyer,parent,bps) values
  (${tenant},${buyer},${a},1000),(${tenant},${a},${b},1000)`;
  await client`insert into offers(tenant,sku,title,price,cost,available,kind,warranty_days)
 values(${tenant},${cards},'批次测试',500,100,2,'card',30)`;
  await post(db, tenant, 'cards', 'inventory', 'equity', 200n);
  for (const batch of [first, second]) {
    await client`insert into inventory_batches(tenant,sku,id,quantity,unit_cost,source)
   values(${tenant},${cards},${batch},1,100,'自营')`;
    await client`insert into stock_cards(tenant,sku,batch_id,fingerprint,sealed)
   values(${tenant},${cards},${batch},${batch},'test')`;
  }
  const visit = randomUUID();
  const view = async (sku: string) =>
    app.request('/api/guest/view', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Visit': visit, 'X-Visit-Source': 'campaign' },
      body: JSON.stringify({ slug: tenant, sku }),
    });
  expect((await view(cards)).status).toBe(200);
  await view(cards);
  await view(other.sku);
  await client`update inventory_batches set acquired_at=now()-interval '3 days' where tenant=${tenant} and id=${first}`;
  const { id } = await withVisit(visit, () =>
    withTenant(tenant, () =>
      buy(tenantDatabase(db), user, { requestId: randomUUID(), sku: cards, expectedCents: '500' })
    )
  );
  await finish(db, user, id, 'claimed');
  await submit(db, user, { orderId: id, revision: 0, action: 'message', body: '请换货' });
  expect(await (await admin('issues?kind=support')).json()).toMatchObject({
    items: [{ reason: 'support', sku: cards, purchase: id, title: '批次测试', amount: '500' }],
  });
  await submit(db, owner, { orderId: id, revision: 1, action: 'replace', body: '' });
  await submit(db, user, { orderId: id, revision: 2, action: 'message', body: '申请补偿' });
  await submit(db, owner, {
    orderId: id,
    revision: 3,
    action: 'close',
    body: '批准补偿',
    decision: 'credit',
    creditCents: '30',
  });
  const expected = {
    sales: '500',
    cost: '100',
    commission: '80',
    replacements: '100',
    compensation: '30',
    profit: '190',
    refunds: '0',
  };
  const path = `analysis?days=7&by=batch&sku=${cards}`;
  expect(await (await admin(path)).json()).toMatchObject({
    total: { ...expected, started: 1, paid: 1, claimed: 1, retained: 1 },
    items: [{ ...expected, sku: cards, batch: first }],
    more: false,
  });
  expect(await (await admin('analysis')).json()).toMatchObject({
    journey: [{ source: 'campaign', visitors: 1, started: 1, paid: 1, claimed: 1, refunded: 0 }],
    total: { ...expected, views: 2, age: 3, direct: 1, started: 2, paid: 1, claimed: 1, retained: 1 },
    items: [
      { ...expected, sku: cards, batch: null },
      { sku, direct: 0, started: 1, paid: 0, profit: '0' },
    ],
  });
  expect(await (await other.admin(path)).json()).toMatchObject({
    total: { started: 0, profit: '0' },
    items: [],
  });
  expect((await admin('analysis?days=365')).status).toBe(400);
  expect((await admin('analysis?by=tenant')).status).toBe(400);
  expect((await admin('analysis?sku=bad')).status).toBe(400);
});

it('失败回调关联原订单和金额，跨店与普通账号不能重试，按代次投递一次后退出待办', async () => {
  const { tenant, actor, buyer, sku, admin } = await setup(),
    other = await setup();
  const order = await buy(db, { tenant, buyer }, { requestId: randomUUID(), sku, expectedCents: '500' });
  expect(await processNext(db, tenant)).toBe('done');
  const [hook] = await client`update hook_deliveries set status='dead',attempts=6,generation=6
  where tenant=${tenant} and order_id=${order.id} and state='reserved' returning id,generation`;
  const queue = async () => (await admin('issues?kind=hook')).json();
  expect(await queue()).toMatchObject({
    items: [{ purchase: order.id, reason: 'hook', sku, ref: hook.id, generation: 6, amount: '500' }],
  });
  const retry = asUser(await issueSession(db, tenant, actor), 'hooks');
  expect((await asUser(await issueSession(db, tenant, buyer), 'hooks')('retry', hook)).status).toBe(403);
  expect(
    (await asUser(await issueSession(db, other.tenant, other.actor), 'hooks')('retry', hook)).status
  ).toBe(409);
  expect((await retry('retry', hook)).status).toBe(200);
  expect((await retry('retry', hook)).status).toBe(409);
  expect(await queue()).toMatchObject({ items: [] });
});

it('同店多岗位按会话切换，另一会话不叠加权限', async () => {
  const { tenant, buyer, actor } = await setup();
  const token = await issueSession(db, tenant, buyer),
    other = await issueSession(db, tenant, buyer);
  await client`insert into staff_assignments(tenant,buyer,issuer,duty,accepted_at) values(${tenant},${buyer},${actor},'audit',now()-interval '1 minute')`;
  const [role] =
    await client`insert into staff_assignments(tenant,buyer,issuer,duty,accepted_at) values(${tenant},${buyer},${actor},'operations',now()) returning id`;
  const switchTo = (id: string) =>
    app.request('/api/staff', {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ action: 'select', id }),
    });
  expect((await switchTo(randomUUID())).status).toBe(409);
  expect((await switchTo(role.id)).status).toBe(200);
  const note = { tag: '跟进', note: '客户回访', revision: 0 };
  expect((await asUser(other)(`customers/${buyer}`, note)).status).toBe(403);
  expect((await asUser(token)(`customers/${buyer}`, note)).status).toBe(200);
});

it('下单先于浏览上报，迟到浏览和重试不覆盖来源，取消订单只计发起', async () => {
  const { tenant, buyer, sku, admin } = await setup();
  const requestId = randomUUID(),
    visit = randomUUID();
  const start = () =>
    withVisit(
      visit,
      () =>
        withTenant(tenant, () =>
          openCheckout(tenantDatabase(db), { tenant, buyer }, { requestId, sku, expectedCents: '500' })
        ),
      'social'
    );
  await start();
  await start();
  await cancelCheckout(db, { tenant, buyer }, requestId);
  const journey = [{ source: 'social', visitors: 1, started: 1, paid: 0, claimed: 0, refunded: 0 }];
  expect((await (await admin('analysis')).json()).journey).toEqual(journey);
  const response = await app.request('/api/guest/view', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Visit': visit, 'X-Visit-Source': 'campaign' },
    body: JSON.stringify({ slug: tenant, sku }),
  });
  expect(response.status).toBe(200);
  expect(await (await admin('analysis')).json()).toMatchObject({ journey, total: { views: 1 } });
});
