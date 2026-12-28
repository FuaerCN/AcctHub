import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installFulfillment } from '../../apps/api/fulfillment.ts';
import { installIdentity } from '../../apps/api/identity.ts';
import { issueSession } from '../identity/index.ts';
import { balance, post } from '../ledger/index.ts';
import { accessList, issueKey, place, withAgent } from '../reseller/index.ts';
import { checkSource } from './controls.ts';
import { fulfillment } from './fulfillment.ts';
import { type Actor, buy, finish } from './index.ts';
import { history } from './promotions.ts';
import { snapshot } from './read.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试库');
const client = postgres(url),
  db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
installFulfillment(app, db);
afterAll(async () => {
  await client.end();
});
async function fixture() {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    staff = randomUUID(),
    sku = randomUUID();
  const actor = { tenant, buyer };
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
 (${tenant},${buyer},'agent@example.org','agent','-'),(${tenant},${staff},'admin@example.org','admin','-')`);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'测试',100,30,10)`
  );
  await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 1000n);
  const admin = await issueSession(db, tenant, staff),
    agent = await issueSession(db, tenant, buyer);
  const { key } = await issueKey(db, actor);
  const request = (input?: unknown, token = admin, action = '') =>
    app.request(`/api/manage/fulfillment${action}`, {
      method: input ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: input ? JSON.stringify(input) : undefined,
    });
  const command = () => ({ sku, requestId: randomUUID(), expectedCents: '100' });
  const reseller = (input: ReturnType<typeof command>) =>
    withAgent(db, key, (tx, user) => place(tx, user, input));
  return { actor, request, command, reseller, agent, staff, key, admin };
}
it('跨渠道并发领取共用额度，重放不再计件，超额不扣款且允许退款', async () => {
  const { actor, request, command, reseller, agent } = await fixture();
  const limit = { version: 0, minutes: 60, capacity: 1, reviewCents: '0' };
  expect((await request(limit, agent)).status).toBe(403);
  expect((await request({ ...limit, minutes: 0 })).status).toBe(400);
  expect((await Promise.all([request(limit), request(limit)])).map((r) => r.status).sort()).toEqual([
    200, 409,
  ]);
  const input = command();
  const order = await buy(db, actor, input);
  const extra = await buy(db, actor, command());
  const claim = () => finish(db, actor, order.id, 'claimed');
  const resell = command();
  const outcomes = await Promise.allSettled([claim(), reseller(resell)]);
  expect(outcomes.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  const failed = outcomes.find((r) => r.status === 'rejected');
  expect(failed?.reason.message).toBe('FULFILLMENT_LIMIT');
  expect(await (await request()).json()).toEqual({
    ...limit,
    version: 1,
    used: 1,
    alerts: '',
    hourly: 0,
    perBuyer: 0,
    perIp: 0,
    units: 0,
  });
  await expect(buy(db, actor, command())).rejects.toThrow('FULFILLMENT_LIMIT');
  expect((await buy(db, actor, input)).id).toBe(order.id);
  if (outcomes[0].status === 'fulfilled') {
    expect((await claim())?.state).toBe('claimed');
    await expect(reseller(resell)).rejects.toThrow('FULFILLMENT_LIMIT');
  } else {
    expect((await reseller(resell))?.order.state).toBe('claimed');
    await expect(claim()).rejects.toThrow('FULFILLMENT_LIMIT');
    expect((await finish(db, actor, order.id, 'refunded'))?.state).toBe('refunded');
  }
  expect((await finish(db, actor, extra.id, 'refunded'))?.state).toBe('refunded');
  expect(await balance(db, actor.tenant, `wallet:${actor.buyer}`)).toBe(900n);
  expect(await db.execute(sql`SELECT available FROM offers WHERE tenant=${actor.tenant}`)).toMatchObject([
    { available: 9 },
  ]);
  expect(
    await db.execute(
      sql`SELECT event FROM ledger_entries WHERE tenant=${actor.tenant} AND debit='unearned' AND credit='sales'`
    )
  ).toHaveLength(1);
  expect((await request({ ...limit, version: 1, capacity: 0 })).status).toBe(200);
  expect((await reseller(command()))?.order.state).toBe('claimed');
});
it('滚动窗口按真实完成时间重算，缩短窗口释放名额，另一店不受影响', async () => {
  const a = await fixture(),
    b = await fixture();
  const limit = { version: 0, minutes: 30, capacity: 1, reviewCents: '0' };
  await a.request(limit);
  await b.request(limit);
  await db.execute(sql`INSERT INTO purchases(tenant,buyer,sku,request_id,title,price,cost,state,created_at,finished_at)
 VALUES(${a.actor.tenant},${a.actor.buyer},${a.command().sku},gen_random_uuid(),'旧记录',100,30,'claimed',now()-interval '2 hours',now()-interval '10 minutes')`);
  await expect(a.reseller(a.command())).rejects.toThrow('FULFILLMENT_LIMIT');
  expect((await b.reseller(b.command()))?.order.state).toBe('claimed');
  expect((await a.request({ ...limit, version: 1, minutes: 5 })).status).toBe(200);
  expect((await fulfillment(db, a.actor.tenant)).used).toBe(0);
  const attempts = await Promise.allSettled(Array.from({ length: 4 }, () => a.reseller(a.command())));
  expect(attempts.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(await balance(db, a.actor.tenant, `wallet:${a.actor.buyer}`)).toBe(900n);
});
it('普通订单实付达到审核阈值需独立放行，改规则不追溯，退款不再可审', async () => {
  const a = await fixture(),
    b = await fixture();
  const limit = { version: 0, minutes: 60, capacity: 0, reviewCents: '100' };
  expect((await a.request(limit)).status).toBe(200);
  const cmd = a.command();
  const large = await buy(db, a.actor, cmd);
  expect(large).toMatchObject({ reviewPending: true });
  expect(await buy(db, a.actor, cmd)).toEqual(large);
  expect((await snapshot(db, a.actor)).orders[0]).toMatchObject({ reviewPending: true });
  expect((await history(db, a.actor, '', 1)).orders[0]).toMatchObject({ reviewPending: true });
  const canceled = await buy(db, a.actor, a.command());
  expect((await finish(db, a.actor, canceled.id, 'refunded'))?.state).toBe('refunded');
  expect((await a.request({ id: canceled.id }, undefined, '/approve')).status).toBe(409);
  expect((await a.reseller(a.command()))?.order.state).toBe('claimed');
  const admin = { tenant: a.actor.tenant, buyer: a.staff };
  await post(db, admin.tenant, 'admin-fund', 'cash', `wallet:${admin.buyer}`, 100n);
  const own = await buy(db, admin, a.command());
  expect((await a.request({ id: own.id }, undefined, '/approve')).status).toBe(409);
  await finish(db, admin, own.id, 'refunded');
  expect((await a.request({ ...limit, reviewCents: '101', version: 1 })).status).toBe(200);
  const small = await buy(db, a.actor, a.command());
  expect((await finish(db, a.actor, small.id, 'claimed'))?.state).toBe('claimed');
  const claim = () => finish(db, a.actor, large.id, 'claimed');
  await expect(claim()).rejects.toThrow('REVIEW_REQUIRED');
  expect(await (await a.request(undefined, undefined, '/reviews')).json()).toMatchObject({
    items: [{ id: large.id, threshold: '100' }],
  });
  const approve = () => a.request({ id: large.id }, undefined, '/approve');
  expect((await a.request({ id: large.id }, a.agent, '/approve')).status).toBe(403);
  expect((await b.request({ id: large.id }, undefined, '/approve')).status).toBe(409);
  expect((await Promise.all([approve(), approve()])).map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await claim()).toMatchObject({ state: 'claimed' });
  expect(await (await a.request(undefined, undefined, '/reviews')).json()).toMatchObject({ items: [] });
  expect((await fulfillment(db, a.actor.tenant)).used).toBe(3);
});

it('分销地址限制校验 IPv4 和 IPv6，未知来源拒绝，清空后恢复', async () => {
  const { actor, key } = await fixture();
  const allowed = (address?: string) => withAgent(db, key, async () => true, address);
  await accessList(db, actor, ['192.0.2.1', '2001:db8::1']);
  expect(await allowed()).toBeNull();
  expect(await allowed('192.0.2.2')).toBeNull();
  expect(await allowed('192.0.2.1')).toBe(true);
  expect(await allowed('2001:db8::1')).toBe(true);
  await accessList(db, actor, []);
  expect(await allowed()).toBe(true);
});

it('网段拦截按租户生效且仅管理员可解除', async () => {
  const { actor, admin, agent } = await fixture();
  const send = (token: string, id?: number) =>
    app.request(`/api/manage/controls/blocks${id ? `/${id}` : ''}`, {
      method: id ? 'DELETE' : 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: id ? undefined : JSON.stringify({ ip_pattern: '192.0.2.9/24', reason: '测试' }),
    });
  expect((await send(agent)).status).toBe(403);
  const response = await send(admin);
  expect(response.status).toBe(200);
  const { item } = await response.json();
  expect(item.ip_pattern).toBe('192.0.2.0/24');
  await expect(checkSource(db, actor.tenant, '192.0.2.30')).rejects.toThrow('FORBIDDEN');
  await checkSource(db, randomUUID(), '192.0.2.30');
  await checkSource(db, actor.tenant, '192.0.3.30');
  expect((await send(agent, item.id)).status).toBe(403);
  expect((await send(admin, item.id)).status).toBe(200);
  await checkSource(db, actor.tenant, '192.0.2.30');
});

it('风控与采购预算原子更新，密码重置仅店主可操作且立即注销旧会话', async () => {
  const { admin, agent, actor, request, command, staff } = await fixture();
  const send = (path: string, data: unknown, token = admin) =>
    app.request(`/api/manage/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  const limits = {
    rule: {
      version: 0,
      minutes: 5,
      capacity: 10,
      hourly: 20,
      perIp: 4,
      perBuyer: 1,
      units: 1,
      alerts: 'ops@example.org',
      reviewCents: '0',
    },
    budget: { version: 0, cents: '300' },
  };
  expect((await send('controls/rules', limits)).status).toBe(200);
  expect(await (await request()).json()).toEqual({ ...limits.rule, version: 1, used: 0 });
  await db.execute(
    sql`insert into integration_settings(tenant,buyer,kind,settings) values(${actor.tenant},${staff},'mail','{"enabled":true}'::jsonb)`
  );
  const purchase = await buy(db, actor, command());
  expect(purchase).toMatchObject({ reviewPending: true });
  expect(
    await db.execute(
      sql`select scene,reference,recipient from integration_deliveries where tenant=${actor.tenant}`
    )
  ).toMatchObject([{ scene: 'risk.review', reference: purchase.id, recipient: 'ops@example.org' }]);
  const overview = await app.request('/api/manage/controls', {
    headers: { Authorization: `Bearer ${admin}` },
  });
  expect(await overview.json()).toMatchObject({ events: [{ order_no: purchase.id, mail_alert_count: 0 }] });
  const password = { buyer: actor.buyer, version: 0, password: randomUUID() };
  expect((await send('members/password', password, agent)).status).toBe(403);
  expect((await send('members/password', password)).status).toBe(200);
  expect((await send('members/password', password)).status).toBe(409);
  expect((await request(undefined, agent)).status).toBe(401);
});
