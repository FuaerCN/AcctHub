import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { installIdentity } from '../../apps/api/identity.ts';
import type { Actor } from '../store/index.ts';
import { grantAgent } from './agents.ts';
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
  const updateName = (display_name: string) =>
    app.request('/api/account/profile', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ display_name }),
    });
  expect((await updateName('x')).status).toBe(400);
  expect((await updateName('  总店管理员  ')).status).toBe(200);
  expect(await (await request('me', undefined, token)).json()).toMatchObject({
    buyer: admin.buyer,
    displayName: '总店管理员',
  });
  expect(await (await request('me', undefined, member.token)).json()).not.toHaveProperty('displayName');
  expect(await (await app.request('/api/setup/status')).json()).toMatchObject({
    initialized: true,
    requires_setup: false,
    has_admin_secret: false,
  });
  expect(
    (
      await app.request('/api/setup/initialize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
    ).status
  ).toBe(403);
  expect((await request('logout', {}, token)).status).toBe(200);
  expect((await updateName('旧会话')).status).toBe(401);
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

it('同店代理工作台仅在绑定域和原浏览器中核销一次，不能切换租户', async () => {
  const slug = randomUUID(),
    source = 'https://main.example.org',
    target = 'https://agent.example.org',
    other = 'https://other.example.org';
  const owner = await createTenant(db, slug, 'owner@example.org', randomUUID());
  const email = 'agent@example.org';
  const user = (await (
    await request('register', { slug, email, password: randomUUID(), displayName: '分销用户' })
  ).json()) as { token: string };
  const post = (origin: string, path: string, body: unknown, session?: string, cookie?: string) =>
    app.request(`${origin}/api/auth/sso/${path}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...(session ? { Authorization: `Bearer ${session}` } : {}),
        ...(cookie ? { Cookie: cookie } : {}),
      },
      body: JSON.stringify(body),
    });
  vi.stubEnv('STORE_ORIGIN', source);
  vi.stubEnv('SITE_HOSTS', JSON.stringify({ 'agent.example.org': slug, 'other.example.org': randomUUID() }));
  try {
    const start = () => post(source, 'issue', { redirect_path: '/agent' }, user.token);
    expect((await start()).status).toBe(403);
    expect(await grantAgent(db, owner, email)).toBe(true);
    expect(await (await start()).json()).toEqual({ redirect_url: `${target}/sso/callback?prepare=1` });
    const prepare = await post(target, 'prepare', {});
    const cookie = prepare.headers.get('set-cookie')?.split(';')[0];
    expect(cookie).toBeTruthy();
    const challenge = new URL(
      ((await prepare.json()) as { redirect_url: string }).redirect_url
    ).searchParams.get('challenge');
    const issue = async () => {
      const response = await post(source, 'issue', { redirect_path: '/agent', challenge }, user.token);
      const url = new URL(((await response.json()) as { redirect_url: string }).redirect_url);
      expect(url.origin).toBe(target);
      return new URLSearchParams(url.hash.slice(1)).get('ticket');
    };
    const ticket = await issue();
    expect((await post(target, 'exchange', { ticket })).status).toBe(403);
    expect((await post(other, 'exchange', { ticket }, undefined, cookie)).status).toBe(401);
    const exchange = () => post(target, 'exchange', { ticket }, undefined, cookie);
    const responses = await Promise.all([exchange(), exchange()]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 401]);
    const accepted = responses.find((r) => r.ok);
    if (!accepted) throw new Error('缺少代理工作台会话');
    const { token } = (await accepted.json()) as { token: string };
    expect(await (await request('me', undefined, token)).json()).toMatchObject({
      role: 'agent',
      slug,
      displayName: '分销用户',
    });
    const revoked = await issue();
    expect((await request('logout', {}, user.token)).status).toBe(200);
    expect((await post(target, 'exchange', { ticket: revoked }, undefined, cookie)).status).toBe(401);
  } finally {
    vi.unstubAllEnvs();
  }
});
