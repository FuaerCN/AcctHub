import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { relate } from '../finance/index.ts';
import { createTenant, issueSession } from '../identity/index.ts';
import { balance, post } from '../ledger/index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());
function api(token: string) {
  return (path: string, data?: object) =>
    app.request(`/api/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
}
it('邀请仅绑定新注册，同租户唯一归属，佣金入账且不可成环', async () => {
  const slug = randomUUID();
  const owner = await createTenant(db, slug, 'owner@test.local', randomUUID());
  const admin = api(await issueSession(db, owner.tenant, owner.buyer));
  const parent = randomUUID();
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${owner.tenant},${parent},'agent@test.local','disabled','agent')`
  );
  const agent = api(await issueSession(db, owner.tenant, parent));
  expect((await agent('referrals', { bps: 9000 })).status).toBe(403);
  expect((await admin('referrals', { bps: 1000 })).status).toBe(200);
  const { invite } = (await (await agent('referrals')).json()) as { invite: string };
  const email = 'new@test.local';
  const registration = { email, password: randomUUID(), slug, invite };
  expect((await api('')('auth/register', { ...registration, invite: randomUUID() })).status).toBe(409);
  const pair = await Promise.all([
    api('')('auth/register', registration),
    api('')('auth/register', registration),
  ]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await (await agent('referrals')).json()).toMatchObject({ count: 1 });
  const success = pair.find((r) => r.ok);
  if (!success) throw new Error('缺少注册成功的响应');
  const { token } = (await success.json()) as { token: string };
  const user = api(token);
  const [child] = await db.execute<{ buyer: string }>(
    sql`select buyer from accounts where tenant=${owner.tenant} and email=${email}`
  );
  await post(db, owner.tenant, `seed:${child.buyer}`, 'cash', `wallet:${child.buyer}`, 1000n);
  const { sku } = (await (
    await admin('offers', { title: '邀请测试', price: '200', cost: '100', available: 2 })
  ).json()) as { sku: string };
  const { id } = (await (
    await user('orders', { sku, requestId: randomUUID(), expectedCents: '200' })
  ).json()) as { id: string };
  expect((await user(`orders/${id}/claim`, {})).status).toBe(200);
  expect(await balance(db, owner.tenant, `wallet:${parent}`)).toBe(10n);
  await db.execute(
    sql`update accounts set role='agent' where tenant=${owner.tenant} and buyer=${child.buyer}`
  );
  await expect(
    relate(db, owner.tenant, { email: 'agent@test.local', parent: email, bps: 100 })
  ).rejects.toThrow();
  const other = randomUUID();
  await createTenant(db, other, 'admin@test.local', randomUUID());
  expect((await api('')('auth/register', { ...registration, slug: other })).status).toBe(409);
});
