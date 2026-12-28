import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { installHooks } from '../../apps/api/hooks.ts';
import { processNext } from '../jobs/timeline.ts';
import { rotateData } from '../keys/index.ts';
import { post } from '../ledger/index.ts';
import { type Actor, buy, finish } from '../store/index.ts';
import { dispatchIntegrations } from './integrations.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url),
  db = drizzle(client);
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await client.end();
});

it('商家渠道按店隔离，凭据随邮件密钥轮换，订单与工单触发实际投递', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    member = randomUUID(),
    sku = randomUUID(),
    secret = randomUUID();
  const actor: Actor = { tenant, buyer, role: 'admin' };
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('*', async (c, next) => {
    c.set('actor', actor);
    await next();
  });
  installHooks(app, db);
  const send = (path: string, data?: unknown) =>
    app.request(`/api/manage/connectors/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { 'Content-Type': 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
    });
  const invoke = async (path: string, data?: unknown) => {
    const result = await send(path, data);
    expect(result.status, path).toBe(200);
    const body = await result.text();
    expect(body).not.toContain(secret);
    return JSON.parse(body) as Record<string, unknown>;
  };
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},'admin@example.org','admin','test'),(${tenant},${member},'user@example.org','member','test')`
  );
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'测试',300,100,20)`
  );
  await post(db, tenant, 'fund', 'cash', `wallet:${member}`, 1000n);
  const target = 'https://notify.example.org/events';
  const calls: string[] = [];
  vi.stubGlobal('fetch', async (input: string, init: RequestInit) => {
    calls.push(input);
    if (input === 'https://api.openai.com/v1/chat/completions')
      return Response.json({ choices: [{ message: { content: '{"title":"测试标题"}' } }] });
    if (input !== target && input !== 'https://api.resend.com/emails') throw new Error('非预期目标');
    if (init.redirect !== 'error') throw new Error('不应跟随重定向');
    return Response.json({ ok: true });
  });
  const data = { name: '商家', events: ['order.created', 'order.delivered'], secret, url: target };
  expect((await send('hook/save', data)).status).toBe(400);
  vi.stubEnv('STORE_INTEGRATION_ENDPOINTS', JSON.stringify([{ tenant, url: target }]));
  const hook = await invoke('hook/save', data);
  const { id } = hook.webhook as { id: number };
  expect(await invoke('hook/test', { id })).toMatchObject({ ok: true, status: 200 });
  await invoke('notify/save', { webhook_url: target, events: ['new_ticket'] });
  expect(await invoke('notify/test', {})).toMatchObject({ sentWebhook: true });
  await invoke('mail/save', {
    enabled: true,
    from_email: 'orders@example.org',
    api_key: secret,
    auto_send_order: true,
  });
  expect(await invoke('mail/test', { to_email: 'buyer@example.org' })).toMatchObject({ ok: true });
  await invoke('ai/save', { api_key: secret });
  await invoke('ai/test', {});
  expect(await invoke('ai/optimize', { product: { title: '旧标题' } })).toMatchObject({
    suggestion: { title: '测试标题' },
  });
  expect(await rotateData(db, 'mail', tenant, buyer, 1, 2)).toMatchObject({ remaining: '0' });
  expect(await invoke('notify/risk', {})).toMatchObject({ mail_sent_count: 1 });
  const before = calls.length;
  const who = { tenant, buyer: member };
  const order = await buy(db, who, { sku, requestId: randomUUID(), expectedCents: '300' });
  await finish(db, who, order.id, 'claimed');
  await db.execute(
    sql`INSERT INTO support_tickets(tenant,buyer,topic,subject) VALUES(${tenant},${member},'other','测试')`
  );
  expect(await processNext(db, tenant)).toBe('done');
  expect(await processNext(db, tenant)).toBe('done');
  await dispatchIntegrations(db);
  await dispatchIntegrations(db);
  expect(calls).toHaveLength(before + 4);
  expect(await invoke('mail/resend', { order: order.id })).toMatchObject({
    mail_status: 'sent',
    to: 'user@example.org',
  });
  expect(await invoke('mail')).toMatchObject({ config: { has_api_key: true } });
  const guest = randomUUID(),
    request = randomUUID(),
    mailbox = 'receipt@example.org';
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${guest},${`${guest}@guest.invalid`},'member','receipt')`
  );
  await db.execute(
    sql`insert into guest_receipts(tenant,buyer,email,sku,digest,request_id) values(${tenant},${guest},${mailbox},${sku},${randomUUID()},${request})`
  );
  await post(db, tenant, 'guest-fund', 'cash', `wallet:${guest}`, 300n);
  const shopper = { tenant, buyer: guest };
  const sale = await buy(db, shopper, { sku, requestId: request, expectedCents: '300' });
  expect((await send('mail/resend', { order: sale.id })).ok).toBe(false);
  await finish(db, shopper, sale.id, 'claimed');
  await processNext(db, tenant);
  await processNext(db, tenant);
  await dispatchIntegrations(db);
  await dispatchIntegrations(db);
  expect(
    await db.execute(
      sql`select recipient,status from integration_deliveries where tenant=${tenant} and scene='order.delivered' and reference=${sale.id} and recipient<>''`
    )
  ).toMatchObject([{ recipient: mailbox, status: 'sent' }]);
  expect(await invoke('mail/resend', { order: sale.id })).toMatchObject({ to: mailbox, mail_status: 'sent' });
  await invoke('hook/remove', { id });
  expect(await invoke('hook')).toEqual({ webhooks: [] });
  actor.role = 'member';
  expect((await send('mail')).status).toBe(403);
});
