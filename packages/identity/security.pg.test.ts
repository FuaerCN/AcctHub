import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { generate } from 'otplib';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installIdentity } from '../../apps/api/identity.ts';
import type { Actor } from '../store/index.ts';
import { createTenant, issueSession, session } from './index.ts';
import { confirm, revoke, setup } from './security.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await client.end();
});

function call(path: string, token?: string, data?: unknown, method = data ? 'POST' : 'GET') {
  return app.request(`/api/auth/${path}`, {
    method,
    headers: { Authorization: `Bearer ${token ?? ''}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
  });
}

it('两个设备同时互相撤销时仅一个操作生效，保留一个有效会话', async () => {
  const { tenant, buyer } = await createTenant(db, randomUUID(), 'devices@ex.org', randomUUID());
  const tokens = await Promise.all([issueSession(db, tenant, buyer), issueSession(db, tenant, buyer)]);
  const [a, b] = await Promise.all(tokens.map((token) => session(db, token)));
  if (!a || !b) throw new Error('缺少设备会话');
  const result = await Promise.all([revoke(db, a, b.session_id), revoke(db, b, a.session_id)]);
  expect(result.filter(Boolean)).toHaveLength(1);
  expect((await Promise.all(tokens.map((token) => session(db, token)))).map(Boolean)).toEqual(result);
});

it('绑定发起后会话到期，不能确认验证器或撤销另一设备', async () => {
  const { tenant, buyer } = await createTenant(db, randomUUID(), 'expired@ex.org', randomUUID());
  const actor = await session(db, await issueSession(db, tenant, buyer));
  const otherToken = await issueSession(db, tenant, buyer);
  const other = await session(db, otherToken);
  if (!actor || !other) throw new Error('缺少设备会话');
  const started = await db.transaction((tx) => setup(tx, actor));
  const secret = started && new URL(started.uri).searchParams.get('secret');
  if (!secret) throw new Error('缺少绑定信息');
  await db.execute(
    sql`update sessions set expires_at=clock_timestamp()-interval '1 second' where id=${actor.session_id}`
  );
  expect(await confirm(db, actor, await generate({ secret }))).toBeNull();
  expect(await revoke(db, actor, other.session_id)).toBe(false);
  expect(await session(db, otherToken)).toEqual(other);
  expect(await db.execute(sql`select 1 from recovery_codes where tenant=${tenant}`)).toHaveLength(0);
});

it('管理员验证器绑定、动态验证码和恢复码单次消费及会话管理', async () => {
  const slug = randomUUID(),
    email = 'admin@ex.org',
    password = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, email, password);
  const token = await issueSession(db, tenant, buyer);
  const old = await issueSession(db, tenant, buyer);
  const status = async () =>
    z
      .object({
        available: z.boolean(),
        enabled: z.boolean(),
        remaining: z.int(),
        sessions: z.array(z.object({ current: z.boolean(), id: z.uuid() })),
      })
      .parse(await (await call('security', token)).json());
  const logged = z.object({ token: z.string(), role: z.string() });
  const configured = process.env.STORE_MFA_KEYS;
  vi.stubEnv('STORE_MFA_KEYS', '');
  expect((await status()).available).toBe(false);
  expect((await call('mfa/start', token, { password })).status).not.toBe(200);
  vi.stubEnv('STORE_MFA_KEYS', configured);
  const setup = z
    .object({ uri: z.string() })
    .parse(await (await call('mfa/start', token, { password })).json());
  const secret = new URL(setup.uri).searchParams.get('secret');
  if (!secret) throw new Error('缺少绑定信息');
  vi.useFakeTimers({ toFake: ['Date'] });
  const code = await generate({ secret });
  const result = z
    .object({ codes: z.array(z.string()) })
    .parse(await (await call('mfa/confirm', token, { code })).json());
  expect(result.codes).toHaveLength(8);
  expect((await call('me', old)).status).toBe(401);
  const [stored] = await db.execute<{ sealed: string }>(
    sql`SELECT sealed FROM account_factors WHERE tenant=${tenant}`
  );
  expect(stored.sealed).not.toContain(secret);
  const input = { slug, email, password };
  expect(await (await call('login', '', input)).json()).toEqual({ factorRequired: true });
  expect((await call('login', '', { ...input, code })).status).toBe(401);
  vi.setSystemTime(Date.now() + 31000);
  const next = await generate({ secret });
  const active = logged.parse(await (await call('login', '', { ...input, code: next })).json());
  vi.useRealTimers();
  expect(active.role).toBe('admin');
  const sessions = await status();
  expect(sessions.enabled).toBe(true);
  expect(sessions.sessions).toHaveLength(2);
  const other = sessions.sessions.find((row) => !row.current);
  if (!other) throw new Error('未找到其他会话');
  expect((await call(`sessions/${other.id}`, token, undefined, 'DELETE')).status).toBe(200);
  expect((await call('me', active.token)).status).toBe(401);
  const recovery = () => call('login', '', { ...input, code: result.codes[0] });
  expect((await Promise.all([recovery(), recovery()])).map((r) => r.status).sort()).toEqual([200, 401]);
  expect((await status()).remaining).toBe(7);
  expect((await call('mfa/disable', token, { password, code: result.codes[1] })).status).toBe(200);
  expect((await status()).enabled).toBe(false);
  expect(logged.parse(await (await call('login', '', input)).json()).role).toBe('admin');
});
