import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { generate } from 'otplib';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installIdentity } from '../../apps/api/identity.ts';
import { installMail } from '../../apps/api/mail.ts';
import type { Actor } from '../store/index.ts';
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
  vi.stubEnv('STORE_MFA_KEY', randomBytes(32).toString('hex'));
  vi.stubEnv('STORE_MAIL_KEY', randomBytes(32).toString('hex'));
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
  vi.stubEnv('STORE_MAIL_KEY', randomBytes(32).toString('hex'));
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
