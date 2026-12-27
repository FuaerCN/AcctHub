import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { installAudit } from '../../apps/api/audit.ts';
import { auditCsv } from '../../apps/web/Audit.tsx';
import type { Actor } from '../store/index.ts';
import { audit } from './index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('仅隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());
it('审计只允许同租户管理员查看，分页按微秒和业务标识稳定排序，异常样本和导出不暴露自由文本', async () => {
  const tenant = randomUUID(),
    other = randomUUID(),
    buyer = randomUUID(),
    actor = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant}),(${other},${other})`);
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,password_hash) VALUES(${tenant},${buyer},'private@test.org','测试'),(${tenant},${actor},'admin@test.org','测试')`
  );
  await db.execute(sql`INSERT INTO member_actions(tenant,request_id,actor,buyer,version,action,cents,reason,created_at)
 SELECT ${tenant},gen_random_uuid(),${actor},${buyer},i,'credit',i,'=private','2026-02-01 00:00:00.123456+00' FROM generate_series(1,101) i`);
  const samples = {
    wallets: [`wallet:${buyer}`],
    events: ['voucher:private', '=private'],
    extra: ['private'],
  };
  await db.execute(sql`INSERT INTO finance_alerts(tenant,checked_at,issues,samples) VALUES
 (${tenant},'2026-02-01 12:00Z',3,${JSON.stringify(samples)}::jsonb),(${other},'2026-02-01 12:00Z',99,'{}'),(${tenant},'2026-02-02 00:00Z',4,'{}')`);
  await db.execute(sql`INSERT INTO withdrawals(tenant,buyer,request_id,cents,state,created_at,reviewer,reviewed_at,approved_by,approved_at,payer,paid_at,reference)
  VALUES(${tenant},${buyer},gen_random_uuid(),301,'paid','2026-02-04 01:00Z',${actor},'2026-02-04 02:00Z',${actor},'2026-02-04 02:00Z',${actor},'2026-02-04 03:00Z','private')`);
  await db.execute(sql`INSERT INTO site_changes(tenant,actor,before_change,after_change,changed_at)
   VALUES(${tenant},${actor},'{}','{"brand":"private","version":2}','2026-02-04 04:00Z')`);
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('/api/*', async (c, next) => {
    c.set('actor', { tenant, buyer: actor, role: c.req.header('member') ? 'member' : 'admin' });
    await next();
  });
  installAudit(app, db);
  const url = '/api/audit?from=2026-02-01&to=2026-02-02';
  expect((await app.request(url, { headers: { member: '1' } })).status).toBe(403);
  expect((await app.request(`${url}&before=bad`)).status).toBe(400);
  expect((await app.request(`${url}&tenant=${other}`)).status).toBe(400);
  const review = await (await app.request(`/api/audit?from=2026-02-04&to=2026-02-05&id=${actor}`)).json();
  expect(review).toMatchObject({
    items: [{ action: 'brand' }, { action: 'pay', cents: '301' }, { action: 'approve', target: buyer }],
  });
  expect(JSON.stringify(review)).not.toContain('private');
  const exportRequest = { method: 'POST', body: JSON.stringify({ area: 'audit', count: 2 }) };
  expect(
    (await app.request('/api/audit/export', { ...exportRequest, headers: { member: '1' } })).status
  ).toBe(403);
  expect((await app.request('/api/audit/export', exportRequest)).status).toBe(200);
  const access = await db.execute(
    sql`select area,kind,records from admin_access where tenant=${tenant} order by created_at`
  );
  expect(access).toEqual([
    { area: 'audit', kind: 'read', records: null },
    { area: 'audit', kind: 'export', records: 2 },
  ]);
  const result = await app.request(url);
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toContain('no-store');
  type Page = { items: { key: string }[]; next: string | null };
  const page = (await result.json()) as Page;
  expect(page.items).toHaveLength(100);
  expect(page.items[0]).toMatchObject({ action: 'issues', detail: '3', samples: [buyer] });
  expect(JSON.stringify(page)).not.toContain('private');
  const last = (await (
    await app.request(`${url}&before=${encodeURIComponent(String(page.next))}`)
  ).json()) as Page;
  expect(last.next).toBeNull();
  expect(new Set([...page.items, ...last.items].map((x) => x.key)).size).toBe(102);
  expect(await (await app.request(`${url}&group=alert&id=${actor}`)).json()).toEqual({
    items: [],
    next: null,
  });
});
it('CSV 引号、换行及公式前缀均按文本转义', () => {
  expect(auditCsv([['  =1', '\t+2', '"x,y"', 'a\nb']])).toBe(`"'  =1","' +2","""x,y""","a b"`);
});

it('跨年度仍可追溯授权读取与轮换，三类密钥同秒同版本不合并，历史记录禁止覆盖', async () => {
  const rollback = new Error('隔离审计样本');
  await expect(
    db.transaction(async (tx) => {
      const tenant = randomUUID(),
        actor = randomUUID();
      await tx.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
      await tx.execute(
        sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${actor},'admin@example.org','-','admin')`
      );
      await tx.execute(
        sql`insert into admin_access(tenant,actor,kind,area,created_at) values(${tenant},${actor},'read','audit','2020-01-01T00:00Z')`
      );
      await tx.execute(
        sql`insert into card_rotations(tenant,actor,version,created_at) values(${tenant},${actor},9,'2020-01-01T00:00Z')`
      );
      for (const scope of ['mail', 'mfa']) {
        await tx.execute(
          sql`insert into data_key_tags(scope,version,tag) values(${scope},9,${randomUUID()})`
        );
        await tx.execute(
          sql`insert into data_rotations(tenant,actor,scope,version,created_at) values(${tenant},${actor},${scope},9,'2020-01-01T00:00Z')`
        );
      }
      await expect(
        tx.transaction(async (t) => t.execute(sql`delete from admin_access where tenant=${tenant}`))
      ).rejects.toThrow();
      await expect(
        tx.transaction(async (t) =>
          t.execute(sql`update card_rotations set version=10 where tenant=${tenant}`)
        )
      ).rejects.toThrow();
      await expect(
        tx.transaction(async (t) => t.execute(sql`delete from data_rotations where tenant=${tenant}`))
      ).rejects.toThrow();
      const result = await audit(tx, tenant, {
        group: 'config',
        from: '2020-01-01',
        to: '2020-01-02',
      });
      expect(new Set(result.items.map((x) => x.key)).size).toBe(4);
      expect(
        result.items
          .filter((x) => x.action === 'rotate')
          .map((x) => x.ref)
          .sort()
      ).toEqual(['card:9', 'mail:9', 'mfa:9']);
      throw rollback;
    })
  ).rejects.toBe(rollback);
});
