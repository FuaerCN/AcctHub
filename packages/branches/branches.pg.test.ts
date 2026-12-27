import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { createTenant, issueSession, session } from '../identity/index.ts';
import { balance, post } from '../ledger/index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());
afterEach(() => vi.unstubAllEnvs());
function api(token: string, host = 'https://example.test') {
  return (path: string, data?: object) =>
    app.request(`${host}/api/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
}
async function setup() {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'owner@example.test', randomUUID());
  const admin = api(await issueSession(db, tenant, buyer));
  const email = 'agent@example.test';
  const password = randomUUID();
  const { token } = (await (await api('')('auth/register', { slug, email, password })).json()) as {
    token: string;
  };
  const agent = api(token);
  return { slug, tenant, admin, email, password, token, agent };
}
it('只有代理可开店，并发创建仅一笔且无孤立租户；分店独立密码、账套与访问权限', async () => {
  const { tenant, admin, email, password, token, agent } = await setup();
  const first = { slug: randomUUID(), password: randomUUID(), confirmed: true };
  const second = { ...first, slug: randomUUID() };
  expect((await agent('branches', first)).status).toBe(403);
  expect((await agent('branches')).status).toBe(403);
  expect((await admin('branches', first)).status).toBe(403);
  expect((await admin('agents', { email })).status).toBe(200);
  expect((await agent('branches', { ...first, password })).status).toBe(400);
  expect((await agent('branches', { ...first, confirmed: false })).status).toBe(400);
  const actor = await session(db, token);
  if (!actor) throw new Error('代理未登入');
  await post(db, tenant, 'opening', 'cash', `wallet:${actor.buyer}`, 1000n);
  const responses = await Promise.all([agent('branches', first), agent('branches', second)]);
  expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
  const [{ slug }] = await db.execute<{ slug: string }>(
    sql`select slug from tenants where slug in (${first.slug},${second.slug})`
  );
  expect(
    await db.execute(sql`select 1 from tenants where slug in (${first.slug},${second.slug})`)
  ).toHaveLength(1);
  expect(await (await admin('branches')).json()).toMatchObject({ depth: 0, items: [{ slug, email }] });
  expect((await api('')('auth/login', { slug, email, password })).status).toBe(401);
  const login = (await (await api('')('auth/login', { slug, email, password: first.password })).json()) as {
    token: string;
  };
  const child = await session(db, login.token);
  if (!child) throw new Error('分店未登入');
  expect(child.role).toBe('admin');
  expect(child.tenant).not.toBe(tenant);
  expect(await balance(db, child.tenant, `wallet:${child.buyer}`)).toBe(0n);
  expect(await balance(db, tenant, `wallet:${actor.buyer}`)).toBe(1000n);
  expect(await (await api(login.token)('branches')).json()).toMatchObject({ depth: 1, items: [] });
  const other = randomUUID();
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${other},'other@example.test','disabled','agent')`
  );
  const different = api(await issueSession(db, tenant, other));
  expect(await (await different('branches')).json()).toMatchObject({ items: [] });
  expect((await different('branches', { ...first, slug })).status).toBe(409);
  expect(
    await db.execute(
      sql`select 1 from branches where parent=${tenant} and administrator=${child.buyer} and agent=${actor.buyer}`
    )
  ).toHaveLength(1);
});
it('绑定域名只返回可信主站入口，开店尊重交易暂停', async () => {
  const { slug, token, tenant, email, admin } = await setup();
  await admin('agents', { email });
  vi.stubEnv('SITE_HOSTS', JSON.stringify({ 'demo.example.test': slug }));
  vi.stubEnv('STORE_ORIGIN', 'https://demo.example.test');
  const agent = api(token, 'https://demo.example.test');
  const input = { slug: randomUUID(), password: randomUUID(), confirmed: true };
  expect((await agent('branches', input)).status).toBe(409);
  vi.stubEnv('STORE_ORIGIN', 'https://main.example.test');
  expect(await (await agent('branches')).json()).toMatchObject({ origin: 'https://main.example.test' });
  await db.execute(sql`update tenants set paused=true where tenant=${tenant}`);
  expect(await (await agent('branches', input)).json()).toEqual({ code: 'PAUSED' });
});
it('分店可以继续开店，达到三十二层后拒绝创建', async () => {
  const { tenant, admin, email, agent } = await setup();
  await admin('agents', { email });
  let child = tenant;
  await db.transaction(async (tx) => {
    for (let level = 0; level < 32; level++) {
      const parent = randomUUID();
      await tx.execute(sql`insert into tenants(tenant,slug) values(${parent},${parent})`);
      await tx.execute(sql`insert into accounts(tenant,email,role,password_hash) values
 (${parent},'parent@example.test','agent','disabled'),(${parent},'admin@example.test','admin','disabled')`);
      await tx.execute(sql`insert into branches(parent,agent,branch,administrator)
 select a.tenant,a.buyer,b.tenant,b.buyer from accounts a cross join accounts b
 where a.tenant=${parent} and a.role='agent' and b.tenant=${child} and b.role='admin'`);
      child = parent;
    }
  });
  expect(await (await agent('branches')).json()).toMatchObject({ depth: 32 });
  expect(
    (await agent('branches', { slug: randomUUID(), password: randomUUID(), confirmed: true })).status
  ).toBe(403);
});
