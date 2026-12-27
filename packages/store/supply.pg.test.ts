import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installSupply } from '../../apps/api/supply.ts';
import { inspect } from '../finance/reconcile.ts';
import { post } from '../ledger/index.ts';
import { reveal } from './cards.ts';
import { change } from './catalog.ts';
import { cancelCheckout, openCheckout } from './checkout.ts';
import { type Actor, buy, finish } from './index.ts';
import { batchOrders, expireBatches, manageSupply, supplyCommand, supplyReport } from './supply.ts';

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
