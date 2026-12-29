import { randomBytes, randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { expect, it, vi } from 'vitest';
import { installIdentity } from '../../apps/api/identity.ts';
import { installUpstream } from '../../apps/api/upstream.ts';
import { tenantDatabase, withTenant } from '../database/scope.ts';
import { issueSession } from '../identity/index.ts';
import { balance } from '../ledger/index.ts';
import { type Actor, Conflict } from '../store/index.ts';
import { fallback, recoverDue } from './index.ts';

it('分店外采授权，响应丢失只查原单，明确未受理后仅一次等价切换，撤权不阻断恢复', async () => {
  if (!process.env.ACCT_TEST_URL) throw new Error('缺少测试库');
  const client = postgres(process.env.ACCT_TEST_URL, { max: 2 });
  const url = new URL(process.env.ACCT_TEST_URL);
  url.username = 'accthub_runtime';
  url.password = process.env.STORE_RUNTIME_PASSWORD ?? '';
  const runtime = postgres(url.href, { max: 2 });
  const db = drizzle(client);
  const scoped = tenantDatabase(drizzle(runtime));
  const app = new Hono<{ Variables: { actor: Actor } }>();
  installIdentity(app, db);
  installUpstream(app, db);
  app.onError((e, c) => {
    if (e instanceof Conflict) return c.json({ code: e.message }, 409);
    throw e;
  });
  const tenant = randomUUID(),
    branch = randomUUID(),
    buyer = randomUUID(),
    agent = randomUUID(),
    admin = randomUUID(),
    sku = randomUUID(),
    remoteSku = randomUUID();
  const actor = { tenant: branch, buyer: admin, role: 'admin' as const };
  const choices = ['first', 'backup'].map((source) => ({ source, remoteSku }));
  vi.stubEnv(
    'UPSTREAM_SOURCES',
    JSON.stringify(
      choices.map(({ source }) => ({
        tenant: branch,
        id: source,
        origin: `https://${source}.invalid`,
        key: `ah_${randomBytes(32).toString('hex')}`,
      }))
    )
  );
  vi.stubEnv('UPSTREAM_ROUTES', JSON.stringify([{ tenant: branch, sku, choices }]));
  let reject = false,
    price = '100',
    confirmed = false;
  const requests: string[] = [];
  const lookups: string[] = [];
  vi.stubGlobal('fetch', async (path: string, init: RequestInit) => {
    const backup = path.startsWith('https://backup.invalid');
    if (path.endsWith('/products'))
      return Response.json({
        products: [
          { sku: remoteSku, title: '卡密', price: backup ? price : '100', kind: 'card', available: 4 },
        ],
      });
    if (path.endsWith('/balance')) return Response.json({ currency: 'CNY', cents: '1000' });
    if (init.method === 'POST') {
      requests.push(JSON.parse(String(init.body)).requestId);
      throw new Error('响应超时');
    }
    const requestId = path.split('/').at(-1);
    lookups.push(String(requestId));
    if (backup && confirmed)
      return Response.json({
        requestId,
        order: { id: randomUUID(), kind: 'card', sku: remoteSku, price: '100', state: 'claimed' },
        delivery: randomUUID(),
      });
    if (!backup && reject) return Response.json({ requestId, code: 'NOT_ACCEPTED' }, { status: 409 });
    return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
  });
  try {
    await client`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${branch},${branch})`;
    await client`insert into accounts(tenant,buyer,email,password_hash,role) values
  (${tenant},${buyer},'owner@example.org','-','admin'),(${tenant},${agent},'agent@example.org','-','agent'),
  (${branch},${admin},'admin@example.org','-','admin')`;
    await client`insert into branches(parent,agent,branch,administrator) values(${tenant},${agent},${branch},${admin})`;
    await client`insert into offers(tenant,sku,title,kind,price,cost,available) values(${branch},${sku},'卡密','card',300,100,0)`;
    const owner = await issueSession(db, tenant, buyer),
      shop = await issueSession(db, branch, admin);
    const send = (token: string, path: string, body: unknown) =>
      app.request(`/api/upstream${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    const cmd = { sku, cents: '100', requestId: randomUUID() };
    expect((await send(shop, '/route', cmd)).status).toBe(403);
    expect((await send(owner, '/permissions', { branch, enabled: true, revision: 0 })).status).toBe(200);
    expect((await send(shop, '/budget', { cents: '100', version: 0 })).status).toBe(200);
    expect(await (await send(shop, '/route', { ...cmd, fallback: true })).json()).toMatchObject({
      state: 'unknown',
    });
    const path = `/${cmd.requestId}/fallback`;
    expect((await send(shop, path, {})).status).toBe(409);
    const run = async () => {
      await client`update upstream_orders set check_at=now()-interval '1 minute' where tenant=${branch} and state='unknown'`;
      return withTenant(branch, () => Promise.all([recoverDue(scoped), recoverDue(scoped)]));
    };
    await run();
    expect(lookups).toEqual([requests[0]]);
    expect((await send(shop, path, {})).status).toBe(409);
    reject = true;
    await run();
    await client`update offers set warranty_days=warranty_days+1 where tenant=${branch} and sku=${sku}`;
    expect(await (await send(shop, path, {})).json()).toMatchObject({ code: 'STALE' });
    expect(requests).toHaveLength(1);
    await client`update offers set warranty_days=warranty_days-1 where tenant=${branch} and sku=${sku}`;
    price = '101';
    expect(await (await send(shop, path, {})).json()).toMatchObject({ code: 'SOLD_OUT' });
    expect(requests).toHaveLength(1);
    price = '100';
    const [automatic, one, two] = await Promise.all([
      send(shop, '/route', { ...cmd, fallback: true }),
      fallback(db, actor, cmd.requestId),
      fallback(db, actor, cmd.requestId),
    ]);
    expect(await automatic.json()).toMatchObject({ state: 'unknown' });
    expect(one).toEqual(two);
    expect(requests).toHaveLength(2);
    expect(requests[0]).not.toBe(requests[1]);
    expect((await send(owner, '/permissions', { branch, enabled: false, revision: 1 })).status).toBe(200);
    confirmed = true;
    await run();
    expect((await send(shop, '/route', { ...cmd, requestId: randomUUID() })).status).toBe(403);
    expect(requests).toHaveLength(2);
    expect(await balance(db, branch, 'upstream_wallet')).toBe(100n);
    expect(await client`select id from sellable_cards where tenant=${branch}`).toHaveLength(1);
    expect(
      await client`select state from upstream_orders where tenant=${branch} and fallback_of=${cmd.requestId}`
    ).toMatchObject([{ state: 'imported' }]);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await runtime.end();
    await client.end();
  }
});
