import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { issueSession } from '../identity/index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('必须提供独立的测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = createApp(db);
afterAll(async () => {
  vi.unstubAllEnvs();
  await client.end();
});

async function setup() {
  const tenant = randomUUID(),
    admin = randomUUID(),
    member = randomUUID(),
    a = randomUUID(),
    b = randomUUID(),
    c = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  await db.execute(sql`insert into accounts(tenant,buyer,email,role,password_hash) values
 (${tenant},${admin},'admin@test.local','admin','-'),(${tenant},${member},'customer@test.local','member','-')`);
  await db.execute(sql`insert into offers(tenant,sku,title,price,cost,available,published,kind) values
 (${tenant},${a},'A',100,10,5,false,'license'),(${tenant},${b},'B',100,10,1,false,'license'),(${tenant},${c},'C',100,10,0,false,'card')`);
  const token = await issueSession(db, tenant, admin),
    customer = await issueSession(db, tenant, member);
  const call = (skus: string[], apply = false, published = true, version = 1, session = token) =>
    app.request('/api/manage/site/batch', {
      method: 'POST',
      headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
      body: JSON.stringify({ items: skus.map((sku) => ({ sku, version })), published, apply }),
    });
  const history = () =>
    db.execute(
      sql`select after_change->>'batch' as operation,actor from site_changes where tenant=${tenant}`
    );
  return { a, b, c, tenant, admin, customer, call, history };
}
it('预检不写账，拒绝重复、越权与跨店标识；并发反序提交仅一次，审计关联整批', async () => {
  const { tenant, admin, customer, call, history, a, b, c } = await setup();
  expect((await call([a, a.toUpperCase()])).status).toBe(400);
  expect((await call([a, b], true, true, 1, customer)).status).toBe(403);
  const foreign = await setup();
  expect((await call([a, foreign.b], true)).status).toBe(409);
  const preview = await (await call([a, b, c])).json();
  expect(preview).toMatchObject({
    changed: 3,
    items: expect.arrayContaining([expect.objectContaining({ available: 0, sku: c })]),
  });
  expect(await history()).toHaveLength(0);
  const results = await Promise.all([call([b, a], true), call([a, b], true)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const rows = await history();
  expect(rows).toHaveLength(2);
  expect(rows[0].operation).toBeTruthy();
  expect(rows[1]).toMatchObject({ actor: admin, operation: rows[0].operation });
  expect((await call([a, c], true)).status).toBe(409);
  expect(
    await db.execute(sql`select published,version from offers where tenant=${tenant} and sku=${c}`)
  ).toMatchObject([{ published: false, version: 1 }]);
  expect((await call([a, b], true, true, 2)).ok).toBe(true);
  expect(await history()).toHaveLength(2);
  expect((await call([a, b], true, false, 2)).ok).toBe(true);
  expect(await history()).toHaveLength(4);
});
it('预检后库存异常时阻断整批，不泄露卡密，不可用规则不能绕过上架校验', async () => {
  const { tenant, a, b, c, call, history } = await setup();
  await db.execute(sql`update offers set available=1 where tenant=${tenant} and sku=${c}`);
  await db.execute(
    sql`insert into stock_cards(tenant,sku,fingerprint,sealed) values(${tenant},${c},${randomUUID()},'私密内容')`
  );
  const preview = await (await call([a, c])).json();
  expect(preview).toMatchObject({ blocked: false });
  expect(JSON.stringify(preview)).not.toContain('私密内容');
  await db.execute(sql`update offers set available=2 where tenant=${tenant} and sku=${c}`);
  expect((await call([a, c], true)).status).toBe(409);
  await db.execute(sql`update offers set restricted=true where tenant=${tenant} and sku=${b}`);
  expect(await (await call([a, b])).json()).toMatchObject({ blocked: true });
  expect((await call([a, b], true)).status).toBe(409);
  expect(await history()).toHaveLength(0);
});
