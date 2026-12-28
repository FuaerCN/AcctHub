import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import { generate } from 'otplib';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { installRotation } from '../../apps/api/rotation.ts';
import { issueSession, session } from '../identity/index.ts';
import { authorize, confirm, setup } from '../identity/security.ts';
import * as vault from '../identity/vault.ts';
import { drainMail, notify, sendGuestCode } from '../mail/index.ts';
import type { Actor } from '../store/index.ts';
import { keyStatus, keysFor, material, rotateData, verifyDataKeys } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少隔离测试库');
const client = postgres(url),
  db = drizzle(client);
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(() => client.end());
async function owner() {
  const tenant = randomUUID(),
    buyer = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},'user@example.org','admin','-')`
  );
  const user = await session(db, await issueSession(db, tenant, buyer));
  if (!user) throw new Error('创建账号失败');
  return user;
}
it('待绑定的验证器可在线轮换，保留验证码防重与恢复码，旧密钥退役后可登录', async () => {
  const actor = await owner();
  const { tenant, buyer } = actor;
  const setupInfo = await db.transaction((tx) => setup(tx, actor));
  const secret = setupInfo && new URL(setupInfo.uri).searchParams.get('secret');
  if (!secret) throw new Error('生成验证码失败');
  const input = vault.batch.parse({ items: [{ secret }, { secret, issuer: '独立条目', digits: 8 }] });
  const stored = await vault.add(db, actor, input);
  if (!stored) throw new Error('保管箱保存失败');
  const other = { tenant, buyer: randomUUID() };
  expect((await vault.list(db, other)).items).toHaveLength(0);
  expect(await vault.remove(db, other, stored.ids[0])).toBe(false);
  await verifyDataKeys(db, 'mfa');
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('*', async (c, next) => {
    c.set('actor', actor);
    await next();
  });
  installRotation(app, db);
  const path = '/api/manage/mfa-keys';
  expect(await (await app.request(path)).json()).toMatchObject({ version: 1, available: [2] });
  const run = () => app.request(path, { method: 'POST', body: JSON.stringify({ version: 1, next: 2 }) });
  expect((await Promise.all([run(), run()])).map((r) => r.status).sort()).toEqual([200, 409]);
  using keys = keysFor('mfa');
  const key = material(keys, 2);
  vi.stubEnv('STORE_MFA_KEYS', JSON.stringify({ 2: key.toString('hex') }));
  const restored = await vault.list(db, actor);
  expect(restored.items.length).toBe(2);
  expect(restored.items.every((item) => item.secret === secret)).toBe(true);
  expect(await vault.remove(db, actor, stored.ids[0])).toBe(true);
  vi.useFakeTimers({ toFake: ['Date'] });
  const code = await generate({ secret });
  const result = await confirm(db, actor, code);
  if (!result) throw new Error('验证器轮换后未能确认');
  expect(await db.transaction((tx) => authorize(tx, actor, code))).toBe('invalid');
  vi.setSystemTime(Date.now() + 31000);
  const next = await generate({ secret });
  expect(await db.transaction((tx) => authorize(tx, actor, next))).toBe('ok');
  expect(await db.transaction((tx) => authorize(tx, actor, result.codes[0]))).toBe('ok');
  expect(await keyStatus(db, 'mfa', tenant)).toMatchObject({ version: 2, remaining: '0' });
  expect(
    await db.execute(sql`SELECT key_version FROM account_factors WHERE tenant=${tenant} AND buyer=${buyer}`)
  ).toMatchObject([{ key_version: 2 }]);
  vi.stubEnv('STORE_MFA_KEYS', JSON.stringify({ 2: 'de'.repeat(32) }));
  await expect(verifyDataKeys(db, 'mfa')).rejects.toThrow('UNAVAILABLE');
});
it('邮件按租户在线轮换，跳过占用行，重入和并发写入保留原幂等编号', async () => {
  const actor = await owner(),
    other = await owner();
  const { tenant, buyer } = actor;
  vi.stubEnv('MAIL_FROM', 'test@example.org');
  vi.stubEnv('RESEND_API_KEY', 'offline');
  const sent: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(new Headers(init.headers).get('Idempotency-Key') ?? '');
    return Response.json({ id: randomUUID() });
  });
  await notify(db, other, 'registered');
  await db.transaction(async (tx) => {
    for (let i = 0; i < 51; i++) await notify(tx, actor, 'registered');
  });
  await sendGuestCode(db, tenant, actor, '演示验证码', 'zh-CN');
  await verifyDataKeys(db, 'mail');
  const queue = () =>
    db.execute<{ id: string }>(sql`SELECT id FROM mail_outbox WHERE tenant=${tenant} ORDER BY id`);
  const ids = await queue();
  expect(ids).toHaveLength(52);
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT FROM mail_outbox WHERE id=${ids[0].id} FOR UPDATE`);
    expect(await rotateData(db, 'mail', tenant, buyer, 1, 2)).toMatchObject({ version: 2, remaining: '2' });
    expect(await rotateData(db, 'mail', tenant, buyer, 2, 2)).toMatchObject({ version: 2, remaining: '1' });
  });
  await Promise.all([
    rotateData(db, 'mail', tenant, buyer, 2, 2),
    notify(db, actor, 'registered'),
    rotateData(db, 'mail', tenant, buyer, 2, 2),
  ]);
  expect(await keyStatus(db, 'mail', tenant)).toMatchObject({ version: 2, remaining: '0' });
  expect((await keyStatus(db, 'mail', other.tenant)).version).toBe(1);
  const original = await queue();
  using keys = keysFor('mail');
  const target = material(keys, 2);
  const allVersions = process.env.STORE_MAIL_KEYS;
  vi.stubEnv('STORE_MAIL_KEYS', JSON.stringify({ 2: target.toString('hex') }));
  for (let i = 0; i < 14; i++) await drainMail(db, tenant);
  expect(sent.sort()).toEqual(original.map((r) => r.id).sort());
  expect(
    await db.execute(sql`SELECT FROM mail_outbox WHERE tenant=${tenant} AND sealed IS NOT NULL`)
  ).toHaveLength(0);
  vi.stubEnv('STORE_MAIL_KEYS', allVersions);
  await drainMail(db, other.tenant);
  expect(sent).toHaveLength(original.length + 1);
});
it('禁止跨用途复用密钥', () => {
  vi.stubEnv('STORE_MAIL_KEYS', process.env.STORE_MFA_KEYS);
  expect(() => keysFor('mail')).toThrow('UNAVAILABLE');
});
