import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { installHooks } from '../../apps/api/hooks.ts';
import { installIdentity } from '../../apps/api/identity.ts';
import { issueSession } from '../identity/index.ts';
import type { Actor } from '../store/index.ts';
import { dispatchHooks, receivers } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少独立数据库');
const client = postgres(url);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
installHooks(app, db);
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await client.end();
});
const tenant = randomUUID();
const dest = {
  tenant,
  url: 'https://events.invalid/orders',
  secret: randomBytes(32).toString('hex'),
  since: '2026-01-01T00:00:00Z',
};
it('独立租户配置必须使用 HTTPS、唯一端点和独立密钥', () => {
  for (const entries of [
    [{ ...dest, url: 'http://events.invalid/' }],
    [dest, { ...dest, tenant: randomUUID() }],
    [dest, { ...dest, tenant: randomUUID(), url: 'https://other.invalid/' }],
  ]) {
    vi.stubEnv('STORE_HOOKS', JSON.stringify(entries));
    expect(receivers).toThrow('商户回调配置无效');
  }
});
it('签名回调仅含履约事实，并发认领、失败隔离和管理重试复用相同编号', async () => {
  const buyer = randomUUID(),
    member = randomUUID(),
    sku = randomUUID(),
    orderId = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES (${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
 (${tenant},${buyer},'admin@example.org','admin','-'),(${tenant},${member},'member@example.org','member','-')`);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'测试商品',500,100,1)`
  );
  await db.execute(sql`INSERT INTO purchases(tenant,buyer,request_id,id,sku,title,price,cost) VALUES
 (${tenant},${member},${randomUUID()},${orderId},${sku},'测试商品',500,100)`);
  await db.execute(sql`INSERT INTO purchase_timeline(tenant,order_id,state,occurred_at) VALUES
 (${tenant},${orderId},'reserved','2026-01-02T00:00:00Z')`);
  const calls: Request[] = [];
  let success = false;
  vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
    calls.push(new Request(u, init));
    if (calls.length === 1) throw new Error('模拟超时');
    return new Response(null, { status: success ? 204 : 503 });
  });
  vi.stubEnv('STORE_HOOKS', JSON.stringify([{ ...dest, since: '2026-02-01T00:00:00Z' }]));
  await dispatchHooks(db);
  expect(calls).toHaveLength(0);
  vi.stubEnv('STORE_HOOKS', JSON.stringify([dest]));
  await Promise.all([dispatchHooks(db), dispatchHooks(db)]);
  await dispatchHooks(db);
  expect(calls).toHaveLength(1);
  const request = calls[0],
    raw = await request.text();
  expect(request.redirect).toBe('error');
  expect(request.url).toBe(dest.url);
  const id = request.headers.get('Idempotency-Key');
  expect(JSON.parse(raw)).toEqual({
    id,
    orderId,
    state: 'reserved',
    occurredAt: '2026-01-02T00:00:00.000000Z',
  });
  const signature = createHmac('sha256', Buffer.from(dest.secret, 'hex'))
    .update(`${request.headers.get('X-AcctHub-Timestamp')}.${raw}`)
    .digest('hex');
  expect(request.headers.get('X-AcctHub-Signature')).toBe(`v1=${signature}`);
  for (let i = 1; i < 6; i++) {
    await db.execute(sql`UPDATE hook_deliveries SET due_at=now() WHERE tenant=${tenant}`);
    await dispatchHooks(db);
  }
  const admin = await issueSession(db, tenant, buyer),
    user = await issueSession(db, tenant, member);
  const call = (auth: string, body?: unknown) =>
    app.request(`/api/manage/hooks${body ? '/retry' : ''}`, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
  expect((await call(user)).status).toBe(403);
  const history = z.object({ items: z.array(z.looseObject({ status: z.string() })) });
  expect(history.parse(await (await call(admin)).json()).items).toMatchObject([
    { status: 'dead', generation: 6, httpStatus: 503 },
  ]);
  const retry = { id, generation: 6 };
  expect((await call(admin, { ...retry, url: dest.url })).status).toBe(400);
  expect((await Promise.all([call(admin, retry), call(admin, retry)])).map((r) => r.status).sort()).toEqual([
    200, 409,
  ]);
  success = true;
  await dispatchHooks(db);
  await dispatchHooks(db);
  expect(calls).toHaveLength(7);
  expect(calls.every((r) => r.headers.get('Idempotency-Key') === id)).toBe(true);
  expect(history.parse(await (await call(admin)).json()).items).toMatchObject([
    { status: 'sent', generation: 7, httpStatus: 204 },
  ]);
  expect(await db.execute(sql`SELECT 1 FROM hook_retries WHERE tenant=${tenant}`)).toHaveLength(1);
  await db.execute(sql`UPDATE purchases SET state='claimed',finished_at=now() WHERE id=${orderId}`);
  await db.execute(sql`INSERT INTO order_reversals(tenant,order_id,actor,reason)
  VALUES(${tenant},${orderId},${buyer},'撤销说明不可外发')`);
  let takeover = false;
  vi.stubGlobal('fetch', async (u: string, init: RequestInit) => {
    calls.push(new Request(u, init));
    if (takeover) return new Response(null, { status: 204 });
    takeover = true;
    await db.execute(sql`UPDATE hook_deliveries SET due_at=now() WHERE tenant=${tenant} AND state='revoked'`);
    await dispatchHooks(db);
    return new Response(null, { status: 503 });
  });
  await dispatchHooks(db);
  expect(calls).toHaveLength(9);
  const reversal = await calls[7].text();
  expect(reversal).not.toContain('撤销说明');
  expect(reversal).toBe(await calls[8].text());
  expect(
    await db.execute(
      sql`SELECT status,generation,http_status FROM hook_deliveries WHERE tenant=${tenant} AND state='revoked'`
    )
  ).toMatchObject([{ status: 'sent', generation: 2, http_status: 204 }]);
});
