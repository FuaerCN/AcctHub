import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installIdentity } from '../../apps/api/identity.ts';
import { installSupport } from '../../apps/api/support.ts';
import { issueSession } from '../identity/index.ts';
import { balance } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('必须指定测试库');
const client = postgres(url);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
installSupport(app, db);
afterAll(async () => {
  await client.end();
});

function request(token: string, data?: unknown, query = '') {
  return app.request(`/api/support${query}`, {
    method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: data ? JSON.stringify(data) : undefined,
  });
}
async function fixture(days: number) {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    staff = randomUUID(),
    sku = randomUUID(),
    orderId = randomUUID();
  await db.execute(sql`INSERT INTO tenants (tenant,slug) VALUES (${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts (tenant,buyer,email,role,password_hash)
 VALUES (${tenant},${buyer},'a@test.org','member','-'),(${tenant},${staff},'b@test.org','admin','-')`);
  await db.execute(
    sql`INSERT INTO offers (tenant,sku,title,price,cost,available,kind) VALUES (${tenant},${sku},'卡',300,50,1,'card')`
  );
  await db.execute(sql`INSERT INTO purchases (tenant,buyer,request_id,id,sku,title,price,cost,state,kind,finished_at,warranty_days)
 VALUES (${tenant},${buyer},gen_random_uuid(),${orderId},${sku},'卡',300,50,'claimed','card',now(),${days})`);
  await db.execute(sql`INSERT INTO stock_cards (tenant,sku,fingerprint,sealed,order_id)
 VALUES (${tenant},${sku},'old','old',${orderId}),(${tenant},${sku},'new','new',NULL)`);
  return {
    tenant,
    orderId,
    buyer,
    user: await issueSession(db, tenant, buyer),
    admin: await issueSession(db, tenant, staff),
  };
}
it('普通咨询不依赖订单，只允许本人及本租户客服查看，并发回复与关单按版本互斥', async () => {
  const { user, admin, tenant } = await fixture(0);
  const other = await fixture(0);
  const buyer = randomUUID();
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},'other@test.org','member','-')`
  );
  const peer = await issueSession(db, tenant, buyer);
  const input = { topic: 'account_issue', subject: '账户问题', body: '请核对昵称' };
  const create = await request(user, input, '/tickets');
  expect(create.status).toBe(200);
  const { id } = (await create.json()) as { id: number };
  const path = `/tickets/${id}`;
  expect((await request(user, undefined, '/tickets?view=inbox')).status).toBe(403);
  expect(await (await request(user, undefined, '/tickets')).json()).toMatchObject({
    total: 1,
    items: [{ id, subject: input.subject, messages: null }],
  });
  expect(await (await request(admin, undefined, '/tickets?view=inbox')).json()).toMatchObject({
    total: 1,
    items: [{ id, own: false }],
  });
  expect((await request(peer, undefined, path)).status).toBe(404);
  expect((await request(other.admin, undefined, path)).status).toBe(404);
  const reply = { revision: 1, action: 'message', body: '已核对' };
  expect((await request(other.admin, reply, path)).status).toBe(404);
  expect((await request(peer, reply, path)).status).toBe(404);
  const races = await Promise.all([request(admin, reply, path), request(admin, reply, path)]);
  expect(races.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await request(user, { revision: 1, action: 'close' }, path)).status).toBe(409);
  expect((await request(user, { revision: 2, action: 'close' }, path)).status).toBe(200);
  expect((await request(admin, { ...reply, revision: 3 }, path)).status).toBe(409);
  expect(await (await request(user, undefined, path)).json()).toMatchObject({
    action: 'close',
    messages: [{ staff: false, body: input.body }, { staff: true, body: reply.body }, { action: 'close' }],
  });
});

it('售后工单使用原有质保事件并校验订单归属，两个入口并发更新共享一个版本', async () => {
  const { user, admin, orderId } = await fixture(3);
  const other = await fixture(1);
  const input = { topic: 'after_sale', subject: '请协助', body: '无法打开' };
  expect((await request(user, input, '/tickets')).status).toBe(400);
  expect((await request(other.user, { ...input, orderId }, '/tickets')).status).toBe(404);
  expect((await request(admin, { ...input, topic: 'order_issue', orderId }, '/tickets')).status).toBe(404);
  const created = await request(user, { ...input, orderId }, '/tickets');
  expect(created.status).toBe(200);
  const { id } = (await created.json()) as { id: number };
  const path = `/tickets/${id}`;
  expect((await request(user, { ...input, orderId }, '/tickets')).status).toBe(409);
  expect(await (await request(admin, undefined, path)).json()).toMatchObject({
    orderId,
    subject: input.subject,
    revision: 1,
    price: '300',
  });
  const reply = { action: 'message', body: '正在核实', revision: 1 };
  const race = await Promise.all([request(admin, reply, path), request(admin, { ...reply, orderId })]);
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await request(admin, { action: 'close', revision: 2 }, path)).status).toBe(200);
  expect(await (await request(user)).json()).toMatchObject([
    { id: orderId, messages: [{ revision: 1 }, { revision: 2 }, { revision: 3, action: 'close' }] },
  ]);
});

it('工单消息按租户与订单归属隔离，并发补发只扣一次，原卡永久隔离', async () => {
  const { tenant, orderId, user, admin } = await fixture(7);
  const other = await fixture(0);
  const query = `?orderId=${orderId}`;
  expect(await (await request(user, undefined, query)).json()).toMatchObject([{ id: orderId, own: true }]);
  expect(await (await request(other.user, undefined, query)).json()).toEqual([]);
  expect(await (await request(admin, undefined, query)).json()).toEqual([]);
  expect((await request(user, undefined, `${query}&page=1`)).status).toBe(400);
  expect((await request(user, undefined, '?orderId=bad')).status).toBe(400);
  const initial = { orderId, revision: 0, action: 'message', body: '无法使用' };
  expect((await request(user, initial)).status).toBe(200);
  expect((await request(other.admin, initial)).status).toBe(404);
  expect((await request(user, { orderId, action: 'replace', revision: 1 })).status).toBe(403);
  expect((await request(admin, { ...initial, revision: 1, body: '核对中' })).status).toBe(200);
  const replace = { orderId, action: 'replace', revision: 2 };
  const responses = await Promise.all([request(admin, replace), request(admin, replace)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await balance(db, tenant, 'warranty_cost')).toBe(-50n);
  const rows = await db.execute(
    sql`SELECT fingerprint,order_id,original_order_id FROM stock_cards WHERE tenant=${tenant} ORDER BY id`
  );
  expect([...rows]).toEqual([
    { fingerprint: 'old', order_id: null, original_order_id: orderId },
    { fingerprint: 'new', order_id: orderId, original_order_id: null },
  ]);
  await expect(
    db.execute(
      sql`UPDATE stock_cards SET corrupted_at=NULL, original_order_id=NULL WHERE tenant=${tenant} AND fingerprint='old'`
    )
  ).rejects.toThrow();
  const tickets = (await (await request(user)).json()) as { messages: { action: string }[] }[];
  expect(tickets[0].messages).toHaveLength(3);
  expect(tickets[0].messages[2].action).toBe('replace');
  expect((await request(user, { ...initial, revision: 3 })).status).toBe(200);
  expect((await request(admin, { ...replace, revision: 4 })).status).toBe(409);
  expect((await request(user, { orderId, action: 'close', revision: 4 })).status).toBe(200);
  expect((await request(other.user, { ...initial, orderId: other.orderId })).status).toBe(200);
  expect((await request(other.admin, { ...replace, orderId: other.orderId, revision: 1 })).status).toBe(403);
});

it('补偿限制实付金额、审核人和每单次数，并发审核只入账一次', async () => {
  const { tenant, buyer, orderId, user, admin } = await fixture(7);
  const complaint = { orderId, revision: 0, action: 'message', category: 'invalid', body: '无法激活' };
  const grant = {
    orderId,
    revision: 1,
    action: 'close',
    decision: 'credit',
    creditCents: '60',
    body: '延误补偿',
  };
  expect((await request(user, complaint)).status).toBe(200);
  expect((await request(user, grant)).status).toBe(403);
  expect((await request(admin, { ...grant, creditCents: '300' })).status).toBe(409);
  const responses = await Promise.all([request(admin, grant), request(admin, grant)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  expect((await request(user, { ...complaint, revision: 2 })).status).toBe(200);
  expect((await request(admin, { ...grant, revision: 3 })).status).toBe(409);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(60n);
  expect(await balance(db, tenant, 'service_cost')).toBe(-60n);
  expect(await (await request(user)).json()).toMatchObject([
    {
      compensation: '60',
      paid: '300',
      messages: [{ category: 'invalid' }, { category: 'invalid' }, { category: 'invalid' }],
    },
  ]);
});
