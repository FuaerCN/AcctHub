import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installCatalog } from '../../apps/api/catalog.ts';
import { installIdentity } from '../../apps/api/identity.ts';
import { issueSession } from '../identity/index.ts';
import { post } from '../ledger/index.ts';
import { reveal } from './cards.ts';
import { change } from './catalog.ts';
import { type Actor, buy } from './index.ts';
import { confirmPaid, exportStock } from './stock-access.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url),
  db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
installCatalog(app, db);
afterAll(() => client.end());
it('仅店主允许完整指纹检索和导出在售卡，已付款人工交付互斥且不泄漏凭据', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    customer = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    newCode = randomUUID();
  const a = { tenant, buyer, role: 'admin' } as const;
  const member = { tenant, buyer: customer, role: 'member' } as const;
  await db.execute(sql`insert into tenants(tenant,slug)values(${tenant},${tenant})`);
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,role,password_hash)values(${tenant},${buyer},'owner@demo.invalid','admin','-'),(${tenant},${customer},'user@demo.invalid','member','-')`
  );
  const { sku } = await change(db, a, {
    mode: 'create',
    item: { title: '测试', price: '100', cost: '30', available: 2 },
    codes: [first, second],
  });
  await post(db, tenant, 'fund', 'cash', `wallet:${customer}`, 500n);
  const { id } = await buy(db, member, { requestId: randomUUID(), sku, expectedCents: '100' });
  const admin = await issueSession(db, tenant, buyer),
    user = await issueSession(db, tenant, customer);
  const req = (path: string, token: string, data: unknown) =>
    app.request(`/api/manage/stock/${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  expect((await req('export', user, { sku })).status).toBe(403);
  const response = await req('export', admin, { sku });
  expect(response.headers.get('cache-control')).toContain('no-store');
  expect(await response.json()).toEqual({ codes: [second] });
  expect(await (await req('lookup', admin, { code: first.slice(0, 8) })).json()).toEqual([]);
  const matches = await (await req('lookup', admin, { code: first })).json();
  expect(matches).toMatchObject([{ orderId: id, sku }]);
  expect(JSON.stringify(matches)).not.toContain(first);
  expect((await req('confirm', user, { id, code: newCode, note: '' })).status).toBe(403);
  const results = await Promise.allSettled(
    [1, 2].map(() => confirmPaid(db, a, id, { code: newCode, note: '核验' }))
  );
  expect(results.filter((v) => v.status === 'fulfilled')).toHaveLength(1);
  expect(await reveal(db, tenant, customer, id)).toBe(newCode);
  expect(await exportStock(db, a, sku)).toEqual({ codes: [first, second] });
  const events = await db.execute(sql`select * from stock_access_events where tenant=${tenant}`);
  expect(events).toHaveLength(5);
  for (const value of [first, second, newCode]) expect(JSON.stringify(events)).not.toContain(value);
});
