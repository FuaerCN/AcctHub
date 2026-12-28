import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { reverse } from '../finance/reversals.ts';
import { issueSession } from '../identity/index.ts';
import { balance, post } from '../ledger/index.ts';
import { addCards } from '../store/cards.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = createApp(db);
afterAll(async () => {
  vi.unstubAllEnvs();
  await client.end();
});

function request(path: string, token: string, method = 'GET', data?: unknown) {
  return app.request(`/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
  });
}
it('代理密钥最小权限，余额支付、并发重放与领取原子提交，不能跨渠道查询', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    member = randomUUID(),
    sku = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES (${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash)
 VALUES (${tenant},${buyer},'a@ex.org','agent','-'),(${tenant},${member},'m@ex.org','member','-')`);
  const agentToken = await issueSession(db, tenant, buyer),
    memberToken = await issueSession(db, tenant, member);
  const manage = '/agent/key',
    products = '/reseller/v1/products',
    orders = '/reseller/v1/orders';
  expect((await request(manage, memberToken, 'POST')).status).toBe(403);
  expect((await request(products, agentToken)).status).toBe(401);
  const issued = await request(manage, agentToken, 'POST');
  expect(issued.status).toBe(200);
  const { key, id } = (await issued.json()) as { key: string; id: string };
  expect((await request(manage, agentToken, 'POST')).status).toBe(409);
  expect(await (await request(manage, agentToken)).text()).not.toContain(key);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available,kind) VALUES(${tenant},${sku},'测试',100,30,2,'card')`
  );
  await addCards(db, tenant, sku, ['first', 'second']);
  expect(((await (await request(products, key)).json()) as { products: unknown[] }).products).toHaveLength(1);
  const cmd = { requestId: randomUUID(), sku, expectedCents: '100' };
  expect((await request(orders, key, 'POST', cmd)).status).toBe(409);
  await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 300n);
  const [a, b] = await Promise.all([request(orders, key, 'POST', cmd), request(orders, key, 'POST', cmd)]);
  expect([a.status, b.status]).toEqual([200, 200]);
  const data = (await a.json()) as { delivery: string; order: { id: string } };
  expect(data.delivery).toBe('first');
  expect(await b.json()).toEqual(data);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(200n);
  expect(await (await request(`${orders}/${cmd.requestId}`, key)).json()).toEqual(data);
  const store = { ...cmd, requestId: randomUUID() };
  expect((await request('/orders', agentToken, 'POST', store)).status).toBe(200);
  expect((await request(`${orders}/${store.requestId}`, key)).status).toBe(404);
  expect((await request(orders, key, 'POST', store)).status).toBe(409);
  const admin = randomUUID();
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash)
    VALUES (${tenant},${admin},'admin@ex.org','admin','-')`);
  const adminToken = await issueSession(db, tenant, admin);
  const discount = { email: 'a@ex.org', version: 0, bps: 5000 };
  expect((await request('/finance/rates', agentToken, 'POST', discount)).status).toBe(403);
  expect((await request('/finance/rates', adminToken, 'POST', discount)).status).toBe(200);
  expect((await request('/finance/rates', adminToken, 'POST', discount)).status).toBe(409);
  expect(await (await request(products, key)).json()).toMatchObject({ products: [{ price: '65' }] });
  expect(await (await request(orders, key, 'POST', cmd)).json()).toMatchObject({ order: { price: '100' } });
  const extra = randomUUID();
  await db.execute(
    sql`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${extra},'许可',101,30,1)`
  );
  const purchase = { sku: extra, requestId: randomUUID(), expectedCents: '66' };
  expect(await (await request(orders, key, 'POST', purchase)).json()).toMatchObject({
    order: { price: '66' },
  });
  await reverse(db, { tenant, buyer: admin }, data.order.id, '售后冲正');
  for (const result of [
    await request(`${orders}/${cmd.requestId}`, key),
    await request(orders, key, 'POST', cmd),
  ]) {
    expect(await result.json()).toMatchObject({ order: { state: 'revoked' }, delivery: null });
  }
  expect(
    (
      await request('/support', agentToken, 'POST', {
        orderId: data.order.id,
        action: 'message',
        body: '冲正后',
        revision: 0,
      })
    ).status
  ).toBe(409);
  expect((await request(`${manage}/${id}`, agentToken, 'DELETE')).status).toBe(200);
  expect((await request(products, key)).status).toBe(401);
  const created = (await (await request(manage, agentToken, 'POST')).json()) as { id: string; key: string };
  const rotate = () => request(`${manage}/rotate`, agentToken, 'POST', { id: created.id });
  const results = await Promise.all([rotate(), rotate()]);
  expect(results.map((row) => row.status).sort()).toEqual([200, 409]);
  const successful = results.find((row) => row.ok);
  if (!successful) throw new Error('密钥轮换未成功');
  const result = (await successful.json()) as { id: string; key: string };
  expect((await request(products, created.key)).status).toBe(401);
  expect((await request(products, result.key)).status).toBe(200);
  expect((await request(`${manage}/${result.id}`, agentToken, 'DELETE')).status).toBe(200);
});
