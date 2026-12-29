import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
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
async function fixture() {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    member = randomUUID(),
    sku = randomUUID(),
    slug = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${slug})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash)
 VALUES (${tenant},${buyer},'admin@test.org','admin','-'),(${tenant},${member},'member@test.org','member','-')`);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES (${tenant},${sku},'演示',100,20,3)`
  );
  return {
    tenant,
    slug,
    sku,
    admin: await issueSession(db, tenant, buyer),
    member: await issueSession(db, tenant, member),
  };
}
it('可信域名选择唯一商店，只有本站管理员能发布，变更同步到公开和登录列表', async () => {
  const a = await fixture(),
    b = await fixture();
  const base = 'https://demo.invalid/api';
  vi.stubEnv('SITE_HOSTS', JSON.stringify({ 'demo.invalid': a.slug }));
  const request = (path: string, token?: string, body?: unknown, method = 'PATCH') =>
    app.request(`${base}${path}`, {
      headers: {
        Authorization: `Bearer ${token ?? ''}`,
        'Content-Type': 'application/json',
        'X-Forwarded-Host': 'another.invalid',
      },
      method: body ? method : 'GET',
      body: body ? JSON.stringify(body) : undefined,
    });
  expect(await (await request('/site')).json()).toEqual({ slug: a.slug });
  expect((await request(`/shops/${b.slug}`)).status).toBe(404);
  expect((await request('/manage/site', b.admin)).status).toBe(401);
  expect(
    (
      await request(
        '/auth/register',
        undefined,
        { slug: b.slug, email: 'buyer@test.org', password: randomUUID() },
        'POST'
      )
    ).status
  ).toBe(403);
  const appearance = { theme: 'jade', seoTitle: '新店', seoDescription: '新品上架' };
  const brand = { ...appearance, type: 'brand', brand: '本站', announcement: '质保七日', version: 1 };
  expect((await request('/manage/site', a.member, brand)).status).toBe(403);
  expect((await request('/manage/site', a.admin, brand)).status).toBe(200);
  expect((await request('/manage/site', a.admin, brand)).status).toBe(409);
  expect((await request('/manage/site', a.admin, { ...brand, theme: 'url(...)' })).status).toBe(400);
  const current = await (await request('/manage/site', a.admin)).json();
  expect(current).toMatchObject({ ...appearance, history: [{ snapshot: { version: 1 } }] });
  const visible = {
    type: 'product',
    sku: a.sku,
    version: 1,
    description: '说明',
    category: '授权',
    memberBps: 2500,
    published: true,
  };
  const writes = await Promise.all([
    request('/manage/site', a.admin, visible),
    request('/manage/site', a.admin, visible),
  ]);
  expect(writes.map((r) => r.status).sort()).toEqual([200, 409]);
  const listing = z.looseObject({ offers: z.array(z.looseObject({ sku: z.uuid() })) });
  const before = listing.parse(await (await request(`/shops/${a.slug}`)).json());
  expect(before).toMatchObject({
    ...appearance,
    brand: '本站',
    announcement: '质保七日',
    offers: [{ sku: a.sku, description: '说明', category: '授权' }],
  });
  expect(before.offers[0]).toMatchObject({ price: '100' });
  expect(await (await request('/store', a.member)).json()).toMatchObject({ offers: [{ price: '80' }] });
  expect(before.offers[0]).not.toHaveProperty('cost');
  expect((await request('/manage/site', a.admin, { ...visible, published: false, version: 2 })).status).toBe(
    200
  );
  expect(listing.parse(await (await request(`/shops/${a.slug}`)).json()).offers).toEqual([]);
  expect(listing.parse(await (await request('/store', a.member)).json()).offers).toEqual([]);
  expect(
    (
      await request(
        '/orders',
        a.member,
        { sku: a.sku, expectedCents: '100', requestId: randomUUID() },
        'POST'
      )
    ).status
  ).toBe(409);
  expect(await db.execute(sql`SELECT 1 FROM site_changes WHERE tenant=${a.tenant}`)).toHaveLength(3);
});

it('品牌和展示偏好同版本提交，仅公开白名单字段，陈旧提交回滚', async () => {
  vi.unstubAllEnvs();
  const a = await fixture();
  const base = 'https://main.invalid/api';
  const data = {
    kind: 'brand',
    revision: 0,
    settings: { brand_tagline: '青山', show_api_docs: true, downline_popup_history: 'private' },
    command: { version: 1, type: 'brand', brand: '商城', announcement: '公告' },
  };
  const save = (token: string) =>
    app.request(`${base}/branches/desk/customize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(data),
    });
  expect((await save(a.member)).status).toBe(403);
  expect((await save(a.admin)).status).toBe(200);
  data.command.version = 2;
  data.command.brand = '不应提交';
  expect((await save(a.admin)).status).toBe(409);
  const info = (await (await app.request(`${base}/shops/${a.slug}`)).json()) as {
    brand: string;
    presentation: Record<string, string>;
  };
  expect(info.brand).toBe('商城');
  expect(info.presentation).toEqual({ brand_tagline: '青山', show_api_docs: 'true' });
});
