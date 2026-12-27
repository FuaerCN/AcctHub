import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installSupply } from '../../apps/api/supply.ts';
import { inspect } from '../finance/reconcile.ts';
import { post } from '../ledger/index.ts';
import { submit as submitTicket } from '../support/index.ts';
import { reveal } from './cards.ts';
import { change } from './catalog.ts';
import { cancelCheckout, openCheckout } from './checkout.ts';
import { type Actor, buy, finish } from './index.ts';
import {
  batchOrders,
  expireBatches,
  manageSupply,
  supplyCommand,
  supplyReport,
  traceOrder,
} from './supply.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要临时数据库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 4 }),
  db = drizzle(client);
afterAll(() => client.end());
async function shop() {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    actor = { tenant, buyer, role: 'admin' as const };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${buyer},'shop@example.org','-','admin')`;
  const { sku } = await change(db, actor, {
    mode: 'create',
    item: { title: '带批次卡密', price: '1000', cost: '200', available: 1 },
    codes: [randomUUID()],
  });
  return { actor, tenant, sku };
}
it('临期优先分配，领取前禁止隔离，退出批次只冲减未售单位并保留已交付订单', async () => {
  const { actor, tenant, sku } = await shop();
  const codes = [randomUUID(), randomUUID()];
  await manageSupply(db, actor, {
    mode: 'restock',
    sku,
    version: 1,
    codes,
    source: '厂商甲',
    expiresAt: new Date(Date.now() + 2 * 86400000).toISOString(),
  });
  const report = await supplyReport(db, tenant, 0, 0);
  expect(JSON.stringify(report)).not.toContain(codes[0]);
  const id = String(report.batches.find((b) => b.source === '厂商甲')?.id);
  await post(db, tenant, 'seed', 'cash', `wallet:${actor.buyer}`, 1000n);
  const order = await buy(db, actor, { sku, requestId: randomUUID(), expectedCents: '1000' });
  const cmd = { mode: 'isolate' as const, id, sku, reason: '同批次故障' };
  await expect(manageSupply(db, actor, cmd)).rejects.toThrow('CONFLICT');
  await finish(db, actor, order.id, 'claimed');
  await Promise.all([manageSupply(db, actor, cmd), manageSupply(db, actor, cmd)]);
  expect(await reveal(db, tenant, actor.buyer, order.id)).toBe(codes[0]);
  const after = await supplyReport(db, tenant, 0, 0);
  expect(after.products[0]).toMatchObject({ available: 1, volume: 1 });
  expect(after.batches.find((b) => b.id === id)).toMatchObject({ withdrawn: 1, remaining: 0, delivered: 1 });
  expect(await batchOrders(db, tenant, sku, id, 0)).toEqual({
    items: [{ id: order.id, replaced: false }],
    more: false,
  });
  expect(await batchOrders(db, randomUUID(), sku, id, 0)).toEqual({ items: [], more: false });
  expect(await client`select id from sellable_cards where tenant=${tenant}`).toHaveLength(1);
  expect((await inspect(db, tenant)).count).toBe(0);
});

it('批次退出尊重未付款预留，过期即时停售，双实例清理只记一笔调整', async () => {
  const { actor, sku, tenant } = await shop();
  const [{ id }] = await client`select id from inventory_batches where tenant=${tenant}`;
  const input = { requestId: randomUUID(), sku, expectedCents: '1000' };
  await openCheckout(db, actor, input);
  await expect(manageSupply(db, actor, { mode: 'isolate', sku, id, reason: '暂停' })).rejects.toThrow(
    'CONFLICT'
  );
  await cancelCheckout(db, actor, input.requestId);
  await client`update inventory_batches set acquired_at=now()-interval '2 days',expires_at=now()-interval '1 day' where tenant=${tenant}`;
  expect(await client`select id from sellable_cards where tenant=${tenant}`).toHaveLength(0);
  await Promise.all([expireBatches(db), expireBatches(db)]);
  expect((await client`select available from offers where tenant=${tenant}`)[0].available).toBe(0);
  expect(await client`select id from catalog_changes where tenant=${tenant}`).toHaveLength(2);
  expect((await inspect(db, tenant)).count).toBe(0);
});

it('复制草稿不复制实际库存，批量调价按版本整批回滚，入库成本快照不随估值改变', async () => {
  const { actor, tenant, sku } = await shop();
  const copy = randomUUID();
  await manageSupply(db, actor, { mode: 'copy', sku, version: 1, requestId: copy, title: '新草稿' });
  const entries = [
    { sku, version: 1 },
    { sku: copy, version: 1 },
  ];
  expect(supplyCommand.safeParse({ mode: 'edit', items: [entries[0], entries[0]], cost: '0' }).success).toBe(
    false
  );
  await expect(
    manageSupply(db, actor, { mode: 'edit', items: [entries[0], { sku: copy, version: 2 }], cost: '500' })
  ).rejects.toThrow('STALE');
  await expect(manageSupply(db, actor, { mode: 'edit', items: entries, price: '199' })).rejects.toThrow(
    'BELOW_COST'
  );
  await manageSupply(db, actor, {
    mode: 'edit',
    items: entries,
    cost: '400',
    price: '800',
    reorderAt: 5,
    warrantyDays: 14,
  });
  const report = await supplyReport(db, tenant, 0, 0);
  expect(report.products.find((p) => p.sku === copy)).toMatchObject({
    available: 0,
    kind: 'card',
    published: false,
    price: '800',
    cost: '400',
    suggested: 5,
    warrantyDays: 14,
  });
  expect(report.batches).toHaveLength(1);
  expect(report.batches[0]).toMatchObject({ unitCost: '200' });
  expect((await inspect(db, tenant)).count).toBe(0);
});
it('岗位仅能执行本职操作，供应视图不返回密文和指纹', async () => {
  const { tenant, actor, sku } = await shop();
  const app = new Hono<{ Variables: { actor: Actor } }>();
  const user: Actor = { tenant, buyer: actor.buyer, role: 'member' };
  app.use('*', async (c, next) => {
    c.set('actor', user);
    await next();
  });
  installSupply(app, db);
  const path = '/api/manage/supply';
  const submit = (data: object) =>
    app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  const edit = { mode: 'edit', items: [{ sku, version: 1 }], warrantyDays: 10 };
  const restock = { mode: 'restock', source: '本地', sku, version: 2, codes: [randomUUID()] };
  expect((await app.request(path)).status).toBe(403);
  user.duty = 'procurement';
  const browse = await app.request(path);
  expect(browse.status).toBe(200);
  expect(await browse.text()).not.toMatch(/sealed|fingerprint/i);
  expect((await submit(edit)).status).toBe(403);
  user.duty = 'operations';
  expect((await submit(restock)).status).toBe(403);
  expect((await submit(edit)).status).toBe(200);
  user.duty = 'warehouse';
  expect((await submit(edit)).status).toBe(403);
  expect((await submit(restock)).status).toBe(200);
  user.duty = 'finance';
  expect((await app.request(path)).status).toBe(403);
});

it('采购已核对入库率和卡密样本分别计数，按交付周期、过期和销量估算补货，不创建新采购', async () => {
  const { tenant, actor, sku } = await shop();
  const source = 'supplier-demo',
    request = randomUUID();
  const first = await supplyReport(db, tenant, 0, 0, [source]);
  expect(first.suppliers[0]).toMatchObject({ source, manual: false, samples: 0, attempts: 0, score: null });
  expect(first.products[0]).toMatchObject({
    leadHours: null,
    leadSamples: 0,
    volume: 0,
    usable: 1,
    suggested: 2,
  });
  await client`insert into upstream_orders(tenant,request_id,actor,source,origin,remote_sku,sku,cents,state,created_at,imported_at,remote_id)
   values (${tenant},${request},${actor.buyer},${source},'https://example.invalid',${sku},${sku},200,'imported',now()-interval '49 hours',now()-interval '1 hour',${randomUUID()}),
   (${tenant},${randomUUID()},${actor.buyer},${source},'https://example.invalid',${sku},${sku},200,'rejected',now(),null,null),
   (${tenant},${randomUUID()},${actor.buyer},${source},'https://example.invalid',${sku},${sku},200,'review',now(),null,null)`;
  await client`update inventory_batches set source=${source},upstream_request=${request} where tenant=${tenant}`;
  expect((await supplyReport(db, tenant, 0, 0)).suppliers[0]).toMatchObject({
    score: null,
    samples: 0,
    imported: 1,
  });
  await post(db, tenant, 'fund', 'cash', `wallet:${actor.buyer}`, 1000n);
  const order = await buy(db, actor, { sku, requestId: randomUUID(), expectedCents: '1000' });
  await finish(db, actor, order.id, 'claimed');
  const [{ version }] = await client`select version from offers where tenant=${tenant} and sku=${sku}`;
  await manageSupply(db, actor, {
    mode: 'restock',
    sku,
    version,
    source,
    codes: [randomUUID(), randomUUID(), randomUUID()],
    expiresAt: new Date(Date.now() + 2 * 86400000).toISOString(),
  });
  const report = await supplyReport(db, tenant, 0, 0, [source]);
  expect(report.suppliers).toHaveLength(2);
  expect(report.suppliers.find((v) => !v.manual)).toMatchObject({
    source,
    attempts: 3,
    imported: 1,
    pending: 1,
    samples: 1,
    bad: 0,
    score: 50,
  });
  expect(report.suppliers.find((v) => v.manual)).toMatchObject({
    source,
    attempts: 0,
    samples: 0,
    score: null,
  });
  expect(report.products[0]).toMatchObject({
    volume: 1,
    leadHours: 48,
    leadSamples: 1,
    usable: 3,
    atRisk: 3,
    demand: 2,
    awaiting: true,
    suggested: 5,
  });
  await client`update inventory_batches set acquired_at=now()-interval '2 days',expires_at=now()-interval '1 day' where tenant=${tenant} and upstream_request is null`;
  expect((await supplyReport(db, tenant, 0, 0)).products[0]).toMatchObject({
    available: 3,
    expired: 3,
    usable: 0,
    atRisk: 0,
    suggested: 5,
  });
  expect(await client`select request_id from upstream_orders where tenant=${tenant}`).toHaveLength(3);
});

it('订单反查跨批次和同批换卡，受影响订单去重，普通买家和其他租户均不可读', async () => {
  const { tenant, actor, sku } = await shop();
  const customer = { tenant, buyer: randomUUID(), role: 'member' as const };
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${customer.buyer},'buyer@example.org','-','member')`;
  const codes = [randomUUID(), randomUUID(), randomUUID()];
  await manageSupply(db, actor, { mode: 'restock', sku, version: 1, codes, source: '样本来源' });
  await post(db, tenant, 'fund', 'cash', `wallet:${customer.buyer}`, 2000n);
  async function claim() {
    const order = await buy(db, customer, { sku, requestId: randomUUID(), expectedCents: '1000' });
    await finish(db, customer, order.id, 'claimed');
    return order.id;
  }
  const orderId = await claim();
  for (const revision of [0, 2]) {
    await submitTicket(db, customer, { orderId, revision, action: 'message', body: '无法激活' });
    await submitTicket(db, actor, { orderId, revision: revision + 1, action: 'replace', body: '已补发' });
  }
  const other = await claim();
  const trace = await traceOrder(db, tenant, orderId, 0);
  expect(trace.items).toHaveLength(2);
  expect(trace.items[0]).toMatchObject({ source: '样本来源', active: true, replaced: 1 });
  expect(trace.items[1]).toMatchObject({ active: false, replaced: 1 });
  const affected = await batchOrders(db, tenant, sku, String(trace.items[0].id), 0);
  expect(affected.items).toEqual(
    expect.arrayContaining([
      { id: orderId, replaced: true },
      { id: other, replaced: false },
    ])
  );
  expect(affected.items).toHaveLength(2);
  expect((await supplyReport(db, tenant, 0, 0)).suppliers[0]).toMatchObject({
    manual: true,
    samples: 3,
    bad: 1,
    score: 67,
  });
  expect((await traceOrder(db, randomUUID(), orderId, 0)).items).toEqual([]);
  const app = new Hono<{ Variables: { actor: Actor } }>();
  const user: Actor = { ...customer };
  app.use('*', async (c, next) => {
    c.set('actor', user);
    await next();
  });
  installSupply(app, db);
  const url = '/api/manage/supply/trace?order=';
  expect((await app.request(url + orderId)).status).toBe(403);
  user.duty = 'warehouse';
  expect((await app.request(`${url}bad`)).status).toBe(400);
  const response = await app.request(url + orderId);
  expect(response.status).toBe(200);
  const text = await response.text();
  expect(text).not.toMatch(/sealed|fingerprint|buyer|email|old_card|new_card/i);
  for (const code of codes) expect(text).not.toContain(code);
  expect(JSON.parse(text)).toMatchObject({ items: [{ active: true }, { active: false }] });
});
