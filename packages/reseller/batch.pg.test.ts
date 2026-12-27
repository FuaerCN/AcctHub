import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { reverse } from '../finance/reversals.ts';
import { issueSession } from '../identity/index.ts';
import { balance, post } from '../ledger/index.ts';
import { orderAnswers, setForm } from '../store/forms.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = createApp(db);
afterAll(async () => {
  vi.unstubAllEnvs();
  await client.end();
});

function request(path: string, token: string, method = 'GET', data?: unknown) {
  return app.request(`/api${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
  });
}

it('分销批量请求错误整批回滚，重试与查询相同，冲正后不再下发', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    admin = randomUUID(),
    a = randomUUID(),
    b = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  await db.execute(sql`insert into accounts(tenant,buyer,email,role,password_hash) values
 (${tenant},${buyer},'agent@test.local','agent','-'),(${tenant},${admin},'admin@test.local','admin','-')`);
  await db.execute(sql`insert into offers(tenant,sku,title,price,cost,available) values
 (${tenant},${a},'A',100,10,2),(${tenant},${b},'B',100,10,1)`);
  const { key } = (await (
    await request('/agent/key', await issueSession(db, tenant, buyer), 'POST')
  ).json()) as { key: string };
  const path = '/reseller/v1/batches',
    requestId = randomUUID();
  const owner = { tenant, buyer: admin, role: 'admin' as const };
  await setForm(db, owner, a, {
    revision: 0,
    days: 3,
    fields: [{ label: '接收邮箱', kind: 'email', required: true, limit: 80, options: [] }],
  });
  const cmd = {
    requestId,
    items: [
      { sku: a, form: { revision: 1, values: ['delivery@example.org'] }, quantity: 2, expectedCents: '100' },
      { sku: b, quantity: 1, expectedCents: '100' },
    ],
  };
  await post(db, tenant, 'open', 'cash', `wallet:${buyer}`, 200n);
  const send = () => request(path, key, 'POST', cmd);
  expect((await send()).status).toBe(409);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(200n);
  expect(await db.execute(sql`select from purchases where tenant=${tenant}`)).toHaveLength(0);
  await post(db, tenant, 'more', 'cash', `wallet:${buyer}`, 100n);
  expect(
    (
      await request(path, key, 'POST', {
        ...cmd,
        items: [{ ...cmd.items[0], form: undefined }, cmd.items[1]],
      })
    ).status
  ).toBe(409);
  const [left, right] = await Promise.all([send(), send()]);
  expect([left.status, right.status]).toEqual([200, 200]);
  const data = (await left.json()) as { items: { order: { id: string } }[] };
  expect(data.items).toHaveLength(3);
  for (const child of data.items.slice(0, 2))
    expect((await orderAnswers(db, owner, child.order.id, true))?.items[0].value).toBe(
      'delivery@example.org'
    );
  expect(
    (
      await request(path, key, 'POST', {
        ...cmd,
        items: [{ ...cmd.items[0], form: { revision: 1, values: ['changed@example.org'] } }, cmd.items[1]],
      })
    ).status
  ).toBe(409);
  expect(await right.json()).toEqual(data);
  expect(await (await request('/reseller/v1/balance', key)).json()).toEqual({ currency: 'CNY', cents: '0' });
  expect((await request(path, key, 'POST', { requestId, items: [cmd.items[0]] })).status).toBe(409);
  const read = () => request(`${path}/${requestId}`, key);
  expect(await (await read()).json()).toEqual(data);
  await reverse(db, { tenant, buyer: admin }, data.items[0].order.id, '测试冲正');
  const replay = (await (await send()).json()) as { items: unknown[] };
  expect(replay.items[0]).toMatchObject({ order: { state: 'revoked' }, delivery: null });
  expect(await (await read()).json()).toEqual(replay);
});
