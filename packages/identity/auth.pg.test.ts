import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installIdentity } from '../../apps/api/identity.ts';
import type { Actor } from '../store/index.ts';
import { allowance, createTenant, issueSession } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('必须指定独立的 PostgreSQL 测试库');
const client = postgres(url);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
afterAll(async () => {
  await client.end();
});
function request(path: string, data?: unknown, token?: string) {
  return app.request(`/api/auth/${path}`, {
    method: data ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: data ? JSON.stringify(data) : undefined,
  });
}
it('同邮箱跨租户注册与登录独立，注销仅撤销当前会话，修改密码撤销全部会话', async () => {
  const slug = randomUUID(),
    other = randomUUID(),
    email = 'admin@example.org',
    password = randomUUID();
  const admin = await createTenant(db, slug, email, password);
  await createTenant(db, other, 'other@example.org', randomUUID());
  const wrong = { slug: other, email, password: randomUUID() };
  expect((await request('login', { slug: other, email, password })).status).toBe(401);
  expect((await request('register', { ...wrong, role: 'admin' })).status).toBe(400);
  const member = (await (await request('register', wrong)).json()) as { role: string; token: string };
  expect(member.role).toBe('member');
  expect((await request('register', wrong)).status).toBe(409);
  expect((await request('login', { slug: other, email, password })).status).toBe(401);
  const login = (await (await request('login', { slug, email: email.toUpperCase(), password })).json()) as {
    role: string;
    token: string;
  };
  expect(login.role).toBe('admin');
  const token = await issueSession(db, admin.tenant, admin.buyer);
  expect(await (await request('me', undefined, token)).json()).toEqual({
    buyer: admin.buyer,
    slug,
    email,
    role: 'admin',
    guest: false,
  });
  expect((await request('logout', {}, token)).status).toBe(200);
  expect((await request('me', undefined, token)).status).toBe(401);
  const second = await issueSession(db, admin.tenant, admin.buyer);
  const next = randomUUID();
  expect(
    (await request('password', { currentPassword: randomUUID(), newPassword: next }, login.token)).status
  ).toBe(401);
  expect(
    (await request('password', { currentPassword: password, newPassword: next }, login.token)).status
  ).toBe(200);
  for (const t of [second, login.token]) expect((await request('me', undefined, t)).status).toBe(401);
  expect((await request('me', undefined, member.token)).status).toBe(200);
  expect((await request('login', { slug, email, password })).status).toBe(401);
  expect((await request('login', { slug, email, password: next })).status).toBe(200);
});
it('并发限流只放行固定配额', async () => {
  const key = randomUUID();
  const results = await Promise.all(Array.from({ length: 12 }, () => allowance(db, key, 3)));
  expect(results.filter(Boolean)).toHaveLength(3);
});
