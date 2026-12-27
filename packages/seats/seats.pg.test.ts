import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installIdentity } from '../../apps/api/identity.ts';
import { installSeats } from '../../apps/api/seats.ts';
import { issueSession } from '../identity/index.ts';
import { drainMail } from '../mail/index.ts';
import { reveal } from '../store/cards.ts';
import type { Actor } from '../store/index.ts';
import { snapshot } from '../store/read.ts';
import { dispatchExpiry } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('测试数据库未配置');
const client = postgres(url),
  db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
installSeats(app, db);
afterAll(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await client.end();
});
function call(token: string, path: string, body?: unknown) {
  return app.request(`/api/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
}
it('领取快照不因商品变更漂移，过期不归还凭据，撤销或过期不提醒', async () => {
  const tenant = randomUUID(),
    staff = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
 (${tenant},${staff},'admin@test.org','admin','-'),(${tenant},${buyer},'member@test.org','member','-')`);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available,kind) VALUES(${tenant},${sku},'共享席位',100,50,0,'card')`
  );
  const admin = await issueSession(db, tenant, staff),
    member = await issueSession(db, tenant, buyer);
  const path = 'manage/seats';
  expect((await call(member, path, { days: 2, sku, version: 1 })).status).toBe(403);
  const set = () => call(admin, path, { days: 2, sku, version: 1 });
  expect((await Promise.all([set(), set()])).map((r) => r.status).sort()).toEqual([200, 409]);
  async function reserve() {
    const id = randomUUID();
    await db.execute(sql`INSERT INTO purchases(tenant,buyer,id,request_id,sku,kind,title,price,cost,created_at)
 VALUES(${tenant},${buyer},${id},gen_random_uuid(),${sku},'card','共享席位',100,50,now()-interval '5 days')`);
    await db.execute(sql`INSERT INTO stock_cards(tenant,sku,fingerprint,sealed,order_id) VALUES
 (${tenant},${sku},${id},'测试密文',${id})`);
    return id;
  }
  const active = await reserve(),
    expired = await reserve(),
    revoked = await reserve(),
    later = await reserve();
  const update = () => call(admin, path, { days: 90, sku, version: 2 });
  expect((await update()).status).toBe(409);
  await db.execute(sql`UPDATE purchases SET state='claimed',finished_at=now()-CASE
 WHEN id=${expired} THEN interval '3 days'
 WHEN id=${later} THEN interval '1 hour'
 ELSE interval '40 hours' END WHERE tenant=${tenant}`);
  await db.execute(
    sql`INSERT INTO order_reversals(tenant,order_id,actor,reason) VALUES(${tenant},${revoked},${staff},'撤销')`
  );
  expect((await update()).status).toBe(200);
  expect(await (await call(admin, path)).json()).toMatchObject([{ days: 90, pending: false }]);
  const listing = z.object({
    items: z.array(z.object({ id: z.uuid(), state: z.string(), days: z.number() })),
  });
  expect(listing.parse(await (await call(admin, 'seats')).json()).items).toEqual([]);
  expect((await snapshot(db, { tenant, buyer })).due).toBe(2);
  const entries = listing.parse(await (await call(member, 'seats')).json()).items;
  expect(entries).toContainEqual({ id: expired, state: 'expired', days: 2 });
  expect(entries).toContainEqual({ id: revoked, state: 'revoked', days: 2 });
  expect(entries).toContainEqual({ id: active, state: 'active', days: 2 });
  expect(await reveal(db, tenant, buyer, expired)).toBeNull();
  expect(await reveal(db, tenant, buyer, revoked)).toBeNull();
  await expect(
    db.execute(sql`UPDATE stock_cards SET order_id=NULL WHERE order_id=${expired}`)
  ).rejects.toThrow();
  expect((await call(member, 'seats/language', { lang: 'en' })).status).toBe(200);
  vi.stubEnv('MAIL_FROM', 'test@test.org');
  vi.stubEnv('RESEND_API_KEY', 'offline');
  const inbox: string[] = [];
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    inbox.push(String(init.body));
    return Response.json({ id: randomUUID() });
  });
  expect((await call(member, 'seats/language', { lang: 'en', hours: 0 })).status).toBe(200);
  await dispatchExpiry(db);
  expect(
    await db.execute(sql`select 1 from mail_outbox where tenant=${tenant} and kind='expiry'`)
  ).toHaveLength(0);
  expect((await call(member, 'seats/language', { lang: 'en', hours: 168 })).status).toBe(200);
  expect((await call(member, 'seats/language', { lang: 'en', hours: 9 })).status).toBe(400);
  expect(await (await call(member, 'seats')).json()).toMatchObject({ hours: 168 });
  await Promise.all([dispatchExpiry(db), dispatchExpiry(db)]);
  await dispatchExpiry(db);
  const messages = await db.execute(
    sql`SELECT sealed,expires_at<=(SELECT expires_at FROM seat_terms WHERE order_id=${active}) AS bounded FROM mail_outbox WHERE tenant=${tenant} AND kind='expiry'`
  );
  expect(messages).toMatchObject([{ bounded: true }]);
  expect(JSON.stringify(messages)).not.toContain(active);
  await drainMail(db);
  const mine = inbox.filter((message) => message.includes(tenant));
  expect(mine).toHaveLength(1);
  expect(mine[0]).toContain(active);
  expect(mine[0]).toContain('expires soon');
  expect(mine[0]).not.toContain('测试密文');
  await db.execute(sql`UPDATE seat_terms SET notified_at=null WHERE tenant=${tenant} and order_id=${active}`);
  await dispatchExpiry(db);
  // 服务期重算并重新入队后，旧通知不得使用新服务期的投递资格。
  await db.execute(sql`UPDATE seat_terms SET notified_at=null WHERE tenant=${tenant} and order_id=${active}`);
  await dispatchExpiry(db);
  await drainMail(db, tenant);
  expect(inbox.filter((message) => message.includes(tenant))).toHaveLength(2);
  await db.execute(sql`UPDATE seat_terms SET notified_at=null WHERE tenant=${tenant} and order_id=${active}`);
  await dispatchExpiry(db);
  await call(member, 'seats/language', { lang: 'en', hours: 0 });
  await drainMail(db, tenant);
  expect(inbox.filter((message) => message.includes(tenant))).toHaveLength(2);
  expect(
    await db.execute(
      sql`SELECT status,sealed FROM mail_outbox WHERE tenant=${tenant} AND kind='expiry' AND status='cancelled'`
    )
  ).toMatchObject([
    { status: 'cancelled', sealed: null },
    { status: 'cancelled', sealed: null },
  ]);
});
