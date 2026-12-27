import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { installIdentity } from '../../apps/api/identity.ts';
import { installLocales } from '../../apps/api/locales.ts';
import { createTenant, issueSession } from '../identity/index.ts';
import type { Actor } from '../store/index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('需要隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
installLocales(app, db);
afterAll(() => client.end());
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
function api(token: string) {
  return (path: string, data?: object) =>
    app.request(`/api/manage/locales/${path}`, {
      method: data ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify(data),
    });
}
async function setup() {
  const slug = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, 'admin@test.local', randomUUID());
  const sku = randomUUID();
  await db.execute(
    sql`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'原文',100,30,4)`
  );
  const admin = api(await issueSession(db, tenant, buyer));
  const { revision } = (await (await admin(sku)).json()) as { revision: string };
  return { slug, tenant, sku, admin, input: { sku, locale: 'en', revision } };
}
const translation = { title: 'Product', category: 'Store', description: 'Details' };
it('发布需要人工确认，竞争审核只成功一次，库存不影响译文，原文变更再改回也必须重新审核', async () => {
  const { tenant, admin, sku, input } = await setup();
  const body = { ...input, translation, confirmed: true };
  expect((await admin('review', { ...body, confirmed: false })).status).toBe(400);
  const results = await Promise.all([
    admin('review', body),
    admin('review', { ...body, translation: { ...translation, title: 'Other' } }),
  ]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  await db.execute(
    sql`update offers set available=3,version=version+1 where tenant=${tenant} and sku=${sku}`
  );
  const previous = (await (await admin(sku)).json()) as { revision: string };
  expect(previous).toMatchObject({ translations: { en: { category: 'Store' } } });
  await db.execute(sql`update offers set description='修改' where tenant=${tenant} and sku=${sku}`);
  await db.execute(sql`update offers set description='' where tenant=${tenant} and sku=${sku}`);
  expect(await (await admin(sku)).json()).toMatchObject({ translations: {} });
  expect((await admin('review', { ...body, revision: previous.revision })).status).toBe(409);
  expect(await db.execute(sql`select id from locale_reviews where tenant=${tenant}`)).toHaveLength(1);
});
it('模拟 AI 仅管理员明确请求且限本店，草稿不发布，不传交易数据，输出按契约拒绝非法字段', async () => {
  const { tenant, slug, admin, sku, input } = await setup();
  const other = await setup();
  const send = vi.fn(async (_url: string, _options: RequestInit) => Response.json(translation));
  vi.stubGlobal('fetch', send);
  vi.stubEnv(
    'LOCALE_AI',
    JSON.stringify({ [slug]: { url: 'https://example.invalid/draft', key: 'dummy', model: 'demo' } })
  );
  const request = { ...input, task: 'translate' };
  const member = randomUUID();
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,password_hash) values(${tenant},${member},'member@test.local','disabled')`
  );
  expect((await api(await issueSession(db, tenant, member))('draft', request)).status).toBe(403);
  expect((await other.admin(sku)).status).toBe(404);
  expect((await other.admin('draft', { ...other.input, task: 'translate' })).status).toBe(409);
  expect(send).not.toHaveBeenCalled();
  expect(await (await admin('draft', request)).json()).toEqual({ translation });
  expect(JSON.parse(String(send.mock.calls[0][1].body))).toEqual({
    model: 'demo',
    task: 'translate',
    locale: 'en',
    source: { title: '原文', description: '', category: '' },
  });
  expect(await (await admin(sku)).json()).toMatchObject({ translations: {} });
  send.mockResolvedValueOnce(Response.json({ ...translation, price: '100' }));
  expect((await admin('draft', request)).status).toBe(409);
  send.mockImplementationOnce(async () => {
    await db.execute(sql`update offers set title='更新原文' where tenant=${tenant} and sku=${sku}`);
    return Response.json(translation);
  });
  expect(await (await admin('draft', { ...request, task: 'polish' })).json()).toEqual({ code: 'STALE' });
});

it('五语分别发布，撤回单个语种不影响其他已审译文', async () => {
  const { sku, admin, input } = await setup();
  async function current() {
    return (await (await admin(sku)).json()) as {
      revision: string;
      translations: Record<string, typeof translation>;
    };
  }
  for (const locale of ['zh-CN', 'zh-TW', 'en', 'ja', 'ko']) {
    const { revision } = await current();
    expect((await admin('review', { ...input, revision, locale, confirmed: true, translation })).status).toBe(
      200
    );
  }
  const { revision } = await current();
  expect((await admin('review', { ...input, revision, confirmed: true, translation: null })).status).toBe(
    200
  );
  expect(Object.keys((await current()).translations).sort()).toEqual(['ja', 'ko', 'zh-CN', 'zh-TW']);
});
