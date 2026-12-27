import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { dispatchRestock } from '../content/index.ts';
import { issueSession } from '../identity/index.ts';
import { post } from '../ledger/index.ts';
import { buy, finish } from '../store/index.ts';
import { dispatchPrices, inbox, markRead, setWatch } from './notifications.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL, { max: 4 }),
  db = drizzle(client),
  app = createApp(db);
afterAll(() => client.end());
afterEach(() => {
  vi.unstubAllEnvs();
});

async function fixture() {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    admin = randomUUID(),
    sku = randomUUID();
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values
  (${tenant},${buyer},'notifications@example.org','-','member'),(${tenant},${admin},'owner@example.org','-','admin')`;
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'通知商品',500,200,0)`;
  const token = await issueSession(db, tenant, buyer);
  const call = (route: string, body?: object) =>
    app.request(`/api/${route}`, {
      method: body ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  return {
    tenant,
    sku,
    buyer,
    actor: { tenant, buyer },
    owner: { tenant, buyer: admin, role: 'admin' as const },
    call,
  };
}
it('未启用邮件时仍可订阅，重复到货与降价轮询仅生成一次站内提醒并隔离已读记录', async () => {
  vi.stubEnv('MAIL_FROM', '');
  const { tenant, sku, actor, owner, call } = await fixture();
  const watch = { action: 'watch', sku, target: '450', lang: 'zh-CN', mail: false };
  expect((await call('notifications/watches', { ...watch, target: '500' })).status).toBe(409);
  expect((await call('notifications/watches', { ...watch, mail: true })).status).toBe(409);
  expect((await call('notifications/watches', watch)).status).toBe(200);
  expect((await call('restock-alerts', { sku, lang: 'zh-CN', subscribe: true })).status).toBe(200);
  expect(await (await call('notifications/watches')).json()).toMatchObject({
    items: [{ sku, target: '450', restock: true }],
  });
  await client`update offers set price=449 where tenant=${tenant}`;
  await dispatchPrices(db);
  expect(await (await call('notifications')).json()).toMatchObject({ items: [] });
  await client`update offers set available=1 where tenant=${tenant}`;
  await Promise.all([dispatchPrices(db), dispatchPrices(db)]);
  await Promise.all([dispatchRestock(db), dispatchRestock(db)]);
  const rows =
    await client`select id,kind,cents::text from notifications where tenant=${tenant} order by kind`;
  expect(rows).toMatchObject([
    { kind: 'price', cents: '449' },
    { kind: 'restock', cents: null },
  ]);
  expect(await (await call('notifications/watches')).json()).toMatchObject({
    items: [{ sku, target: null, restock: false }],
  });
  const ids = rows.map((row) => `stock:${row.id}`);
  expect(await markRead(db, owner, ids)).toEqual({ count: 0 });
  const results = await Promise.all([markRead(db, actor, ids), markRead(db, actor, ids)]);
  expect(results[0].count + results[1].count).toBe(2);
  expect(await (await call('notifications?unread=1')).json()).toMatchObject({ items: [] });
  expect(await (await call('notifications/read', { ids })).json()).toEqual({ count: 0 });
  await client`update offers set published=false where tenant=${tenant}`;
  expect(await (await call('notifications')).json()).toMatchObject({ items: [] });
});
it('启用邮件的降价登记仅对可售商品触发且邮件加密，撤销后不重复发送', async () => {
  vi.stubEnv('MAIL_FROM', 'sender@example.org');
  vi.stubEnv('RESEND_API_KEY', 'offline');
  const { tenant, sku, actor } = await fixture();
  const watch = { action: 'watch' as const, sku, target: '450', mail: true, lang: 'en' as const };
  await setWatch(db, actor, watch);
  await setWatch(db, actor, { action: 'cancel', sku });
  await client`update offers set available=1,price=450 where tenant=${tenant}`;
  await dispatchPrices(db);
  expect(await client`select id from notifications where tenant=${tenant}`).toHaveLength(0);
  await setWatch(db, actor, { ...watch, target: '420' });
  await client`update offers set price=420,published=false where tenant=${tenant}`;
  await dispatchPrices(db);
  await client`update offers set published=true where tenant=${tenant}`;
  await Promise.all([dispatchPrices(db), dispatchPrices(db)]);
  const queue = await client`select sealed from mail_outbox where tenant=${tenant} and kind='price'`;
  expect(queue).toHaveLength(1);
  expect(queue[0].sealed).toBeTruthy();
  expect(queue[0].sealed).not.toContain('通知商品');
});
it('订单状态、售后、到期和店主通知按收件人隔离且不返回会话内容', async () => {
  const { actor, owner, tenant, sku, buyer } = await fixture();
  await client`update offers set available=1 where tenant=${tenant}`;
  await post(db, tenant, 'seed', 'cash', `wallet:${buyer}`, 500n);
  const order = await buy(db, actor, { sku, requestId: randomUUID(), expectedCents: '500' });
  await finish(db, actor, order.id, 'claimed');
  await client`insert into seat_terms(tenant,order_id,service_days,expires_at) values(${tenant},${order.id},2,now()+interval '6 hours')`;
  await client`insert into support_events(tenant,order_id,revision,actor,staff,action,body,opened_at)
 values(${tenant},${order.id},1,${owner.buyer},true,'message','内部沟通内容',now())`;
  await client`insert into operator_notices(tenant,topic) values(${tenant},'finance')`;
  const buyerMessages = await inbox(db, actor, { page: 1, unread: '0' });
  expect(buyerMessages.items.map((row) => row.kind).sort()).toEqual(['claimed', 'expiry', 'support']);
  expect(JSON.stringify(buyerMessages)).not.toContain('内部沟通内容');
  expect((await inbox(db, owner, { page: 1, unread: '0' })).items.map((row) => row.kind)).toEqual([
    'finance',
  ]);
});
