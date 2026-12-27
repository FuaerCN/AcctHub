import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { generate } from 'otplib';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installIdentity } from '../../apps/api/identity.ts';
import { installMail } from '../../apps/api/mail.ts';
import { session } from '../identity/index.ts';
import { post } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { buy } from '../store/index.ts';
import { snapshot } from '../store/read.ts';
import { drainMail } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installMail(app, db);
installIdentity(app, db);
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  await client.end();
});
function call(path: string, data?: unknown, token = '') {
  return app.request(`/api/auth/${path}`, {
    method: data ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
  });
}
it('找回码加密排队、匿名响应一致、保留两步验证且只使用一次并撤销旧会话', async () => {
  const tenant = randomUUID(),
    slug = randomUUID(),
    email = 'user@example.org',
    password = randomUUID();
  const inbox: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      inbox.push(JSON.parse(String(init.body)).text);
      return Response.json({ id: randomUUID() });
    })
  );
  vi.stubEnv('RESEND_API_KEY', 'test');
  vi.stubEnv('MAIL_FROM', 'mail@example.org');
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES (${tenant},${slug})`);
  const user = { slug, email, password };
  const { token } = z.object({ token: z.string() }).parse(await (await call('register', user)).json());
  const { uri } = z
    .object({ uri: z.string() })
    .parse(await (await call('mfa/start', { password }, token)).json());
  const secret = new URL(uri).searchParams.get('secret');
  if (!secret) throw new Error('缺少验证器密钥');
  vi.useFakeTimers({ toFake: ['Date'] });
  const { codes } = z
    .object({ codes: z.array(z.string()) })
    .parse(await (await call('mfa/confirm', { code: await generate({ secret }) }, token)).json());
  vi.useRealTimers();
  const request = await call('mail/request', { slug, email });
  expect(request.status).toBe(200);
  expect(await request.text()).toEqual(
    await (await call('mail/request', { slug, email: 'other@example.org' })).text()
  );
  const rows = await db.execute(sql`SELECT sealed FROM mail_outbox WHERE tenant=${tenant}`);
  expect(rows).toHaveLength(2);
  await Promise.all([drainMail(db), drainMail(db)]);
  const reset = inbox.map((v) => v.split('\n')[1]).find((v) => v?.length === 32);
  if (!reset) throw new Error('未收到测试验证码');
  expect(JSON.stringify(rows)).not.toContain(reset);
  const action = { slug, email, reset, password: randomUUID() };
  expect((await call('mail/reset', action)).status).toBe(401);
  const run = () => call('mail/reset', { ...action, code: codes[0] });
  expect((await Promise.all([run(), run()])).map((r) => r.status).sort()).toEqual([200, 401]);
  expect((await call('me', undefined, token)).status).toBe(401);
  expect(await (await call('login', { ...user, password: action.password })).json()).toEqual({
    factorRequired: true,
  });
  await drainMail(db);
  expect(
    await db.execute(
      sql`SELECT id FROM mail_outbox WHERE tenant=${tenant} AND status='sent' AND sealed IS NULL`
    )
  ).toHaveLength(3);
});

it('游客邮箱验证后创建交易主体，同一码并发消费一次，已有密码的用户不能通过游客入口登录', async () => {
  const slug = randomUUID(),
    email = 'checkout@example.org';
  const inbox: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      inbox.push(JSON.parse(String(init.body)).text);
      return Response.json({ id: randomUUID() });
    })
  );
  vi.stubEnv('RESEND_API_KEY', 'test');
  vi.stubEnv('MAIL_FROM', 'mail@example.org');
  await db.execute(sql`insert into tenants(slug) values(${slug})`);
  expect((await call('guest', { slug, email })).status).toBe(200);
  await drainMail(db);
  const code = inbox.map((v) => v.split('\n')[1]).find((v) => v?.length === 24);
  expect(code).toBeTruthy();
  const run = () => call('guest', { slug, email, code });
  const responses = await Promise.all([run(), run()]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
  const token = z.object({ token: z.string() }).parse(await responses.find((r) => r.ok)?.json()).token;
  expect((await call('me', undefined, token)).status).toBe(200);
  const known = 'existing@example.org';
  await call('register', { slug, email: known, password: randomUUID() });
  await call('guest', { slug, email: known });
  expect(
    await db.execute(sql`select 1 from guest_codes join tenants using(tenant) where slug=${slug}`)
  ).toHaveLength(0);
});

it('游客跨设备找回原订单，升级保留余额和交易主体，旧会话全部失效', async () => {
  const slug = randomUUID(),
    tenant = randomUUID(),
    sku = randomUUID(),
    email = 'returning@example.org';
  await client`insert into tenants(tenant,slug) values(${tenant},${slug})`;
  const inbox: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      inbox.push(JSON.parse(String(init.body)).text);
      return Response.json({ id: randomUUID() });
    })
  );
  vi.stubEnv('RESEND_API_KEY', 'test');
  vi.stubEnv('MAIL_FROM', 'mail@example.org');
  const receive = async (length: number) => {
    await drainMail(db, tenant);
    const code = inbox
      .splice(0)
      .map((message) => message.split('\n')[1])
      .find((line) => line?.length === length);
    if (!code) throw new Error('未收到测试邮箱验证码');
    return code;
  };
  const token = async (response: Response) =>
    z.object({ token: z.string() }).parse(await response.json()).token;
  const enter = async (recover: boolean) => {
    const data = { slug, email, recover };
    expect((await call('guest', data)).status).toBe(200);
    return token(await call('guest', { ...data, code: await receive(24) }));
  };
  const first = await enter(false);
  const guest = await session(db, first);
  if (!guest?.guest) throw new Error('需要已验证的游客');
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'游客购买测试',500,0,1)`;
  await post(db, tenant, 'opening', 'cash', `wallet:${guest.buyer}`, 900n);
  const order = await buy(db, guest, { requestId: randomUUID(), sku, expectedCents: '500' });
  const second = await enter(true);
  const verify = async (value: string, isGuest: boolean) => {
    const actor = await session(db, value);
    if (!actor) throw new Error('无有效会话');
    expect(actor).toMatchObject({ tenant, buyer: guest.buyer, guest: isGuest });
    expect(await snapshot(db, actor)).toMatchObject({ balance: '400', orders: [{ id: order.id }] });
  };
  await verify(second, true);
  await call('mail/request', { slug, email });
  const password = randomUUID(),
    reset = await receive(32);
  expect((await call('mail/reset', { slug, email, password, reset })).status).toBe(200);
  for (const old of [first, second]) expect(await session(db, old)).toBeUndefined();
  await verify(await token(await call('login', { slug, email, password })), false);
  const missing = 'nobody@example.org';
  expect((await call('guest', { slug, email: missing, recover: true })).status).toBe(200);
  expect(await client`select 1 from guest_codes where tenant=${tenant} and email=${missing}`).toHaveLength(0);
  await call('guest', { slug, email: missing });
  const code = await receive(24);
  expect((await call('guest', { slug, email: missing, recover: true, code })).status).toBe(401);
  expect(await client`select 1 from accounts where tenant=${tenant} and email=${missing}`).toHaveLength(0);
});
