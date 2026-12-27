import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { issueSession } from '../identity/index.ts';
import { post } from '../ledger/index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('必须提供独立的测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = createApp(db);
afterAll(async () => {
  vi.unstubAllEnvs();
  await client.end();
});

it('规格目录按精选和顺序展示，前后台保持会员价与原文快照，交易仅扣选中规格库存', async () => {
  const tenant = randomUUID(),
    admin = randomUUID(),
    member = randomUUID(),
    first = randomUUID(),
    second = randomUUID(),
    third = randomUUID(),
    hidden = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  await db.execute(sql`insert into accounts(tenant,buyer,email,role,password_hash) values
 (${tenant},${admin},'admin@test.local','admin','-'),(${tenant},${member},'customer@test.local','member','-')`);
  await db.execute(sql`insert into offers(tenant,sku,title,price,cost,available,published) values
 (${tenant},${first},'A',300,100,2,true),(${tenant},${second},'B',500,100,1,true),(${tenant},${third},'C',800,100,1,true),(${tenant},${hidden},'D',900,100,1,false)`);
  const token = await issueSession(db, tenant, admin),
    customer = await issueSession(db, tenant, member);
  const request = (path: string, session: string, data?: object) =>
    app.request(`/api/${path}`, {
      method: data ? (path === 'orders' ? 'POST' : 'PATCH') : 'GET',
      headers: { authorization: `Bearer ${session}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
  const base = {
    type: 'product',
    version: 1,
    category: '软件 / 模板',
    tags: ['Office', '办公'],
    description: '说明',
    memberBps: 2500,
    family: '模板包',
    variant: 'S',
    featured: false,
    priority: 10,
    published: true,
  };
  const update = (sku: string, extra: object = {}) =>
    request('manage/site', token, { ...base, sku, ...extra });
  expect((await update(first, { variant: '' })).status).toBe(400);
  expect((await update(first, { category: '软件//办公' })).status).toBe(400);
  expect((await update(first, { tags: ['Office', 'ＯＦＦＩＣＥ'] })).status).toBe(400);
  expect((await update(first)).status).toBe(200);
  expect((await update(second, { variant: 's' })).status).toBe(409);
  expect((await update(second, { variant: 'L', featured: true, priority: 99 })).status).toBe(200);
  expect((await update(third, { family: '', variant: '', priority: 1 })).status).toBe(200);
  await db.execute(
    sql`update offers set translations='{"en":{"title":"Large","category":"Templates","description":"Details"}}'::jsonb where tenant=${tenant} and sku=${second}`
  );
  const shop = await (await request(`shops/${tenant}`, '')).json();
  expect(shop).toMatchObject({
    offers: [
      {
        sku: second,
        featured: true,
        tags: ['Office', '办公'],
        category: '软件/模板',
        price: '500',
        family: '模板包',
        variant: 'L',
        translations: { en: { title: 'Large' } },
      },
      { sku: third },
      { sku: first },
    ],
  });
  expect(await (await request('store', customer)).json()).toMatchObject({
    offers: [
      { sku: second, price: '400', retail: '500', variant: 'L', tags: ['Office', '办公'] },
      { sku: third },
      { sku: first, price: '250', serviceDays: 0 },
    ],
  });
  await post(db, tenant, 'opening', 'cash', `wallet:${member}`, 1000n);
  expect(
    (await request('orders', customer, { sku: second, expectedCents: '400', requestId: randomUUID() })).status
  ).toBe(200);
  expect(await (await request('store', customer)).json()).toMatchObject({
    offers: [
      { sku: second, available: 0 },
      { sku: third, available: 1 },
      { sku: first, available: 2 },
    ],
  });
  expect(await db.execute(sql`select 1 from site_changes where tenant=${tenant}`)).toHaveLength(3);
});
