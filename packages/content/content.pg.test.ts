import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { issueSession } from '../identity/index.ts';
import { drainMail } from '../mail/index.ts';
import { dispatchRestock } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = createApp(db);
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await client.end();
});
async function fixture() {
  const tenant = randomUUID(),
    slug = randomUUID(),
    admin = randomUUID(),
    member = randomUUID(),
    sku = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES (${tenant},${slug})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
 (${tenant},${admin},'admin@example.org','admin','-'),(${tenant},${member},'buyer@example.org','member','-')`);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'在售商品',500,100,0)`
  );
  return {
    tenant,
    slug,
    sku,
    admin: await issueSession(db, tenant, admin),
    member: await issueSession(db, tenant, member),
  };
}
function call(path: string, token = '', body?: unknown) {
  return app.request(`https://demo.invalid/api${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
}
it('店铺公告和帮助只展示末版公开稿，冲突编辑只能提交一次', async () => {
  const f = await fixture();
  vi.stubEnv('SITE_HOSTS', JSON.stringify({ 'demo.invalid': f.slug }));
  const item = {
    id: randomUUID(),
    kind: 'notice',
    title: '公告',
    body: '## 新店开业\n**欢迎**',
    popup: true,
    version: 0,
    published: true,
  };
  const path = '/manage/articles',
    read = async () => (await call(`/shops/${f.slug}/articles`)).json();
  expect((await call(path, f.member, item)).status).toBe(403);
  expect((await call(path, f.admin, item)).status).toBe(200);
  expect(await read()).toEqual([{ ...item, version: 1 }]);
  const internal = {
    ...item,
    id: randomUUID(),
    presentation: { audience: 'direct_downlines', level: 'highlight', pinned: true },
  };
  expect((await call(path, f.admin, internal)).status).toBe(200);
  expect(await read()).toEqual([{ ...item, version: 1 }]);
  expect(await (await call(path, f.admin)).json()).toContainEqual(
    expect.objectContaining({ id: internal.id, presentation: expect.objectContaining(internal.presentation) })
  );
  expect((await call('/shops/other/articles')).status).toBe(404);
  const edit = () => call(path, f.admin, { ...item, version: 1, published: false });
  expect((await Promise.all([edit(), edit()])).map((r) => r.status).sort()).toEqual([200, 409]);
  expect(await read()).toEqual([]);
  expect((await call(path, f.admin, { ...item, version: 2, kind: 'help' })).status).toBe(400);
  expect((await call(path, f.admin, { ...item, version: 2, kind: 'help', popup: false })).status).toBe(200);
  expect(await read()).toEqual([{ ...item, kind: 'help', popup: false, version: 3 }]);
});
it('同一缺货登记可取消，补货并发轮询仅投递一封加密排队邮件', async () => {
  const f = await fixture();
  vi.stubEnv('SITE_HOSTS', '{}');
  vi.stubEnv('MAIL_FROM', 'test@example.org');
  vi.stubEnv('RESEND_API_KEY', 'offline');
  const inbox: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    inbox.push(String(init.body));
    return Response.json({ id: randomUUID() });
  });
  const path = '/restock-alerts';
  const change = (subscribe = true) => call(path, f.member, { sku: f.sku, subscribe, lang: 'en' });
  expect((await change()).status).toBe(200);
  expect((await change(false)).status).toBe(200);
  expect(await (await call(path, f.member)).json()).toEqual({ enabled: true, items: [] });
  expect((await Promise.all([change(), change()])).map((r) => r.status)).toEqual([200, 200]);
  await dispatchRestock(db);
  await db.execute(sql`UPDATE offers SET available=1,published=false WHERE tenant=${f.tenant}`);
  await dispatchRestock(db);
  const queue = () =>
    db.execute(sql`SELECT sealed FROM mail_outbox WHERE tenant=${f.tenant} AND kind='restock'`);
  expect(await queue()).toHaveLength(0);
  await db.execute(sql`UPDATE offers SET published=true WHERE tenant=${f.tenant}`);
  expect((await change()).status).toBe(409);
  await Promise.all([dispatchRestock(db), dispatchRestock(db)]);
  await dispatchRestock(db);
  expect(await queue()).toHaveLength(1);
  expect(JSON.stringify(await queue())).not.toContain('在售商品');
  await Promise.all([drainMail(db), drainMail(db)]);
  expect(
    inbox.filter((v) => v.includes(f.slug) && v.includes('在售商品') && v.includes('back in stock'))
  ).toHaveLength(1);
  expect(await (await call(path, f.member)).json()).toEqual({ enabled: true, items: [] });
});

it('栏目版本与实物库存联动，退库与归档保留记录', async () => {
  const f = await fixture();
  const tree = {
    revision: 0,
    sections: [
      {
        id: 1,
        name: '数字商品',
        name_en: 'Store',
        slug: 'store',
        sort_order: 1,
        categories: [
          {
            id: 1,
            name: '卡密',
            name_en: 'Cards',
            slug: 'cards',
            source: '',
            icon: '',
            badge_text: '',
            schema_type: '',
            sort_order: 1,
          },
        ],
      },
    ],
  };
  const nav = '/manage/navigation',
    catalog = '/manage/products';
  const data = {
    title: '订阅卡',
    kind: 'card',
    price: '900',
    cost: '300',
    available: 0,
    category: '',
    tags: ['订阅'],
    warranty: 7,
    description: '月卡',
    featured: true,
    instant: false,
    published: true,
    navigation: 1,
  };
  expect((await call(catalog, f.admin, { ...data, navigation: 0, published: false })).status).toBe(200);
  expect((await call(nav, f.member, tree)).status).toBe(403);
  expect((await call(nav, f.admin, tree)).status).toBe(200);
  expect((await call(nav, f.admin, tree)).status).toBe(409);
  expect((await call(nav, f.admin, { revision: 1, sections: [] })).status).toBe(409);
  const response = await call(catalog, f.admin, data);
  expect(response.status).toBe(200);
  const { sku } = (await response.json()) as { sku: string };
  const path = `/manage/products/${sku}`;
  expect((await call(`/offers/${sku}/cards`, f.admin, { codes: [randomUUID()] })).status).toBe(200);
  expect((await call(catalog, f.admin, { ...data, sku, version: 1 })).status).toBe(409);
  expect((await call(`${path}/archive`, f.admin, { version: 2 })).status).toBe(409);
  const [card] = (await (await call(`${path}/cards`, f.admin)).json()) as { id: string }[];
  expect(card).not.toHaveProperty('sealed');
  const remove = () =>
    app.request(`https://demo.invalid/api${path}/cards/${card.id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${f.admin}` },
    });
  expect((await remove()).status).toBe(200);
  expect((await remove()).status).toBe(409);
  expect((await call(`${path}/archive`, f.admin, { version: 3 })).status).toBe(200);
  expect(await (await call(`${path}/cards`, f.admin)).json()).toEqual([]);
});
