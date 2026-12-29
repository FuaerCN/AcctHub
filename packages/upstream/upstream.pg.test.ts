import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { installIdentity } from '../../apps/api/identity.ts';
import { installUpstream } from '../../apps/api/upstream.ts';
import { issueSession } from '../identity/index.ts';
import { balance, post } from '../ledger/index.ts';
import { reveal } from '../store/cards.ts';
import { change } from '../store/catalog.ts';
import { type Actor, buy } from '../store/index.ts';
import { openTicket } from '../support/tickets.ts';
import { saveRule, settings, updateItem } from './console.ts';
import { purchase } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('缺少测试数据库');
const client = postgres(url);
const db = drizzle(client);
const app = new Hono<{ Variables: { actor: Actor } }>();
installIdentity(app, db);
installUpstream(app, db);
afterAll(async () => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await client.end();
});

function request(token: string, path: string, data?: unknown) {
  return app.request(`/api/upstream${path}`, {
    method: data ? 'POST' : 'GET',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: data ? JSON.stringify(data) : undefined,
  });
}
it('上游目录采集只生成未发布的空库存商品，路由更新防并发覆盖并遵守停用设置', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    member = randomUUID(),
    remoteSku = randomUUID();
  const actor = { tenant, buyer, role: 'admin' } as const;
  const source = 'one',
    key = `ah_${randomBytes(32).toString('hex')}`;
  vi.stubEnv(
    'UPSTREAM_SOURCES',
    JSON.stringify([{ tenant, id: source, key, origin: 'https://supplier.invalid' }])
  );
  vi.stubEnv('UPSTREAM_ROUTES', '[]');
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
   (${tenant},${buyer},'owner@test.org','admin','-'),(${tenant},${member},'member@test.org','member','-')`);
  const admin = await issueSession(db, tenant, buyer),
    user = await issueSession(db, tenant, member);
  const gateway = vi.fn(async (path: string) =>
    path.endsWith('/balance')
      ? Response.json({ currency: 'CNY', cents: '200' })
      : Response.json({
          products: [{ sku: remoteSku, title: '选品', price: '99', available: 2, kind: 'card' }],
        })
  );
  vi.stubGlobal('fetch', gateway);
  expect((await request(user, '/console')).status).toBe(403);
  expect((await request(user, '/sync/one', {})).status).toBe(403);
  expect(gateway).not.toHaveBeenCalled();
  expect(await (await request(admin, '/sync/one', {})).json()).toMatchObject({ total: 1, balance: '200' });
  const cmd = { source, remoteSku, expected: '99', action: 'collect' } as const;
  const { sku } = (await (await request(admin, '/items', cmd)).json()) as { sku: string };
  const [item] = await db.execute(
    sql`SELECT kind,published,available FROM offers WHERE tenant=${tenant} AND sku=${sku}`
  );
  expect(item).toMatchObject({ kind: 'card', published: false, available: 0 });
  await expect(updateItem(db, actor, cmd)).rejects.toThrow('DUPLICATE');
  const rule = { sku, version: 1, choices: [{ source, remoteSku, priority: 8, enabled: true }] };
  const attempts = await Promise.allSettled([saveRule(db, actor, rule), saveRule(db, actor, rule)]);
  expect(attempts.filter((x) => x.status === 'fulfilled')).toHaveLength(1);
  const state = await (await request(admin, '/console')).json();
  expect(JSON.stringify(state)).not.toContain(key);
  expect(state).toMatchObject({ rules: [{ version: 2, sku }], logs: [{ total: 1, succeeded: true }] });
  const draft = { requestId: randomUUID(), source, remoteSku, sku, cents: '99', bindingVersion: 1 };
  await expect(purchase(db, actor, draft)).rejects.toThrow('STALE');
  const config = { source, version: 0, name: '仓库', enabled: false, threshold: '100' };
  await settings(db, actor, config);
  await expect(settings(db, actor, config)).rejects.toThrow('STALE');
  await expect(purchase(db, actor, { ...draft, bindingVersion: 2 })).rejects.toThrow('UNAVAILABLE');
  expect(await db.execute(sql`SELECT 1 FROM upstream_orders WHERE tenant=${tenant}`)).toHaveLength(0);
  expect(await (await request(admin, '')).json()).toMatchObject({ routes: [] });
});
it('模拟上游采购响应丢失，按原号并发查单只入库一次，密钥与卡密不回传', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    member = randomUUID(),
    sku = randomUUID(),
    remoteSku = randomUUID();
  const source = 'supplier',
    origin = 'https://vendor.invalid',
    key = `ah_${randomBytes(32).toString('hex')}`;
  vi.stubEnv('UPSTREAM_SOURCES', JSON.stringify([{ tenant, id: source, origin, key }]));
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES (${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash)
 VALUES (${tenant},${buyer},'a@ex.org','admin','-'),(${tenant},${member},'m@ex.org','member','-')`);
  const token = await issueSession(db, tenant, buyer),
    other = await issueSession(db, tenant, member);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available,kind) VALUES(${tenant},${sku},'测试',100,30,0,'card')`
  );
  const product = { sku: remoteSku, title: '上游', price: '30', available: 5, kind: 'card' };
  const code = randomUUID(),
    order = { ...product, id: randomUUID(), state: 'claimed' };
  let remoteRequest = '',
    posts = 0;
  const gateway = vi.fn(async (path: string, init: RequestInit) => {
    if (path === `${origin}/api/reseller/v1/products`) return Response.json({ products: [product] });
    if (init.method === 'POST') {
      posts++;
      remoteRequest = JSON.parse(String(init.body)).requestId;
      throw new Error('响应丢失');
    }
    if (path === `${origin}/api/reseller/v1/orders/${remoteRequest}`)
      return Response.json({ requestId: remoteRequest, order, delivery: code });
    return Response.json({ code: 'NOT_FOUND' }, { status: 404 });
  });
  vi.stubGlobal('fetch', gateway);
  expect((await request(other, '')).status).toBe(403);
  expect((await request(other, '/budget', { version: 0, cents: '60' })).status).toBe(403);
  expect((await request(token, '/budget', { version: 0, cents: '60' })).status).toBe(200);
  expect((await request(token, '/products/no')).status).toBe(404);
  expect(gateway).not.toHaveBeenCalled();
  expect(await (await request(token, '/products/supplier')).json()).toEqual([product]);
  const cmd = { sku, remoteSku, requestId: randomUUID(), source, cents: '30' };
  expect(
    await (await request(token, '', { ...cmd, remoteSku: remoteSku.toUpperCase() })).json()
  ).toMatchObject({ state: 'unknown' });
  // 暂停新交易期间，手动采购的同号重放和按号核对都应可用。
  await db.execute(sql`UPDATE tenants SET paused=true WHERE tenant=${tenant}`);
  const recover = `/${cmd.requestId}/recover`;
  const [before] = await db.execute(
    sql`select warranty_days from offers where tenant=${tenant} and sku=${sku}`
  );
  await db.execute(
    sql`update offers set warranty_days=warranty_days+1 where tenant=${tenant} and sku=${sku}`
  );
  expect(await (await request(token, recover, {})).json()).toMatchObject({ state: 'review' });
  expect(await balance(db, tenant, 'upstream_wallet')).toBe(0n);
  expect(await db.execute(sql`select id from stock_cards where tenant=${tenant}`)).toHaveLength(0);
  await db.execute(
    sql`update offers set warranty_days=${before.warranty_days} where tenant=${tenant} and sku=${sku}`
  );
  const results = await Promise.all([request(token, recover, {}), request(token, '', cmd)]);
  for (const response of results)
    expect(await response.json()).toEqual({ requestId: cmd.requestId, state: 'imported' });
  await db.execute(sql`UPDATE tenants SET paused=false WHERE tenant=${tenant}`);
  expect(posts).toBe(1);
  expect(await balance(db, tenant, 'inventory')).toBe(-30n);
  expect(await balance(db, tenant, 'upstream_wallet')).toBe(30n);
  const cards = await db.execute(sql`SELECT sealed FROM stock_cards WHERE tenant=${tenant}`);
  expect(cards).toHaveLength(1);
  expect(cards[0].sealed).not.toBe(code);
  const text = await (await request(token, '')).text();
  expect(text).not.toContain(key);
  expect(text).not.toContain(code);
  expect(text).toContain(remoteRequest);
  const backup = 'https://backup.invalid';
  vi.stubEnv(
    'UPSTREAM_SOURCES',
    JSON.stringify([
      { tenant, id: source, origin, key },
      { tenant, id: 'backup', origin: backup, key },
    ])
  );
  vi.stubEnv(
    'UPSTREAM_ROUTES',
    JSON.stringify([
      {
        tenant,
        sku,
        choices: [
          { source, remoteSku },
          { source: 'backup', remoteSku },
        ],
      },
    ])
  );
  const target: string[] = [];
  let firstAvailable = false;
  let held = false;
  let resume: () => void = () => undefined;
  const lastUnit = new Promise<void>((resolve) => {
    resume = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (path: string, init: RequestInit) => {
      if (path.endsWith('/balance')) return Response.json({ currency: 'CNY', cents: '300' });
      if (!held && path === `${backup}/api/reseller/v1/products`) {
        held = true;
        await lastUnit;
        return Response.json({ products: [{ ...product, available: 0 }] });
      }
      if (path.endsWith('/products'))
        return Response.json({
          products: [{ ...product, available: path.startsWith(backup) || firstAvailable ? 1 : 0 }],
        });
      if (init.method === 'POST') {
        target.push(path);
        remoteRequest = JSON.parse(String(init.body)).requestId;
        throw new Error('采购响应丢失');
      }
      if (path.startsWith(backup) && path.endsWith(remoteRequest))
        return Response.json({
          requestId: remoteRequest,
          order: { ...order, id: remoteRequest },
          delivery: remoteRequest,
        });
      return Response.json({}, { status: 404 });
    })
  );
  const routed = { sku, requestId: randomUUID(), cents: '30' };
  // 一个请求仍在读目录时，另一请求买下最后一份，后返回的售罄快照不可覆盖原单。
  const slow = request(token, '/route', routed);
  try {
    await vi.waitFor(() => expect(held).toBe(true));
    expect(await (await request(token, '/route', routed)).json()).toMatchObject({ state: 'unknown' });
  } finally {
    resume();
  }
  expect(await (await slow).json()).toMatchObject({ state: 'imported' });
  firstAvailable = true;
  expect(await (await request(token, '/route', routed)).json()).toMatchObject({ state: 'imported' });
  expect(target).toEqual([`${backup}/api/reseller/v1/orders`]);
  expect(await balance(db, tenant, 'upstream_wallet')).toBe(60n);
  expect(await (await request(token, '')).json()).toMatchObject({
    budget: { spent: '60', held: '0', remaining: '0' },
  });
  expect((await request(token, '/route', { ...routed, requestId: randomUUID() })).status).toBe(429);
  expect(target).toHaveLength(1);
});

it('日额度并发预占，跨日未决保留，明确失败释放，管理员改额需版本且互不跨店', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    a = randomUUID(),
    b = randomUUID(),
    remoteSku = randomUUID(),
    other = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${other},${other})`);
  await db.execute(sql`insert into accounts(tenant,buyer,email,role,password_hash) values
 (${tenant},${buyer},'admin@demo.test','admin','disabled'),(${other},${buyer},'admin@demo.test','admin','disabled')`);
  const token = await issueSession(db, tenant, buyer);
  const origin = 'https://supplier.invalid',
    source = 'primary',
    key = `ah_${randomBytes(32).toString('hex')}`;
  vi.stubEnv('UPSTREAM_SOURCES', JSON.stringify([{ tenant, id: source, origin, key }]));
  vi.stubEnv('UPSTREAM_ROUTES', '[]');
  await db.execute(sql`insert into offers(tenant,sku,title,price,cost,available,kind) values
 (${tenant},${a},'A',100,30,0,'card'),(${tenant},${b},'B',100,30,0,'card')`);
  // 昨日已入库不再占用，昨日未决仍占用十分钱。
  const previous = randomUUID();
  await db.execute(sql`insert into upstream_orders(tenant,request_id,actor,source,origin,remote_sku,sku,cents,state,created_at,imported_at,remote_id)
 values(${tenant},${previous},${buyer},${source},${origin},${remoteSku},${a},100,'imported',now()-interval '2 days',now()-interval '2 days',gen_random_uuid()),
 (${tenant},gen_random_uuid(),${buyer},${source},${origin},${remoteSku},${a},10,'review',now()-interval '2 days',null,null)`);
  await post(db, tenant, `upstream:${previous}`, 'inventory', 'upstream_wallet', 100n);
  const gateway = vi.fn(async () => Response.json({ code: 'SOLD_OUT' }, { status: 409 }));
  vi.stubGlobal('fetch', gateway);
  const buy = (sku: string) =>
    request(token, '', { requestId: randomUUID(), source, sku, remoteSku, cents: '30' });
  expect((await buy(b)).status).toBe(429);
  expect(gateway).not.toHaveBeenCalled();
  expect((await request(token, '/budget', { version: 0, cents: 'abc' })).status).toBe(400);
  expect((await request(token, '/budget', { version: 0, cents: '40' })).status).toBe(200);
  expect((await request(token, '/budget', { version: 0, cents: '80' })).status).toBe(409);
  expect(await (await request(await issueSession(db, other, buyer), '')).json()).toMatchObject({
    budget: { cents: '0', held: '0', spent: '0', version: 0 },
  });
  expect(await (await buy(b)).json()).toMatchObject({ state: 'rejected' });
  expect(await (await request(token, '')).json()).toMatchObject({
    budget: { cents: '40', remaining: '30', held: '10', spent: '0' },
  });
  const c = randomUUID();
  await db.execute(
    sql`insert into offers(tenant,sku,title,price,cost,available,kind) values(${tenant},${c},'C',100,30,0,'card')`
  );
  gateway.mockImplementation(async () => {
    throw new Error('上游响应中断');
  });
  const results = await Promise.all([buy(b), buy(c)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 429]);
  expect(gateway).toHaveBeenCalledTimes(2);
  expect(await (await request(token, '')).json()).toMatchObject({
    budget: { held: '40', remaining: '0', spent: '0' },
  });
  expect(
    await db.execute(sql`select request_id from upstream_orders where tenant=${tenant} and state='unknown'`)
  ).toHaveLength(1);
  expect((await request(token, '/budget', { version: 1, cents: '0' })).status).toBe(200);
  expect(await (await request(token, '')).json()).toMatchObject({
    budget: { version: 2, cents: '0', held: '40', remaining: '0' },
  });
});

it('托管连接上线和撤下，预留失效按原单补采、手动履约或退款，售后补发与邮件重试', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    member = randomUUID(),
    source = 'factory',
    remoteSku = randomUUID(),
    origin = 'https://supplier.invalid';
  const actor = { tenant, buyer, role: 'admin' } as const;
  const customer = { tenant, buyer: member, role: 'member' } as const;
  vi.stubEnv(
    'UPSTREAM_SOURCES',
    JSON.stringify([
      { tenant, id: source, origin, standby: true, key: `ah_${randomBytes(32).toString('hex')}` },
    ])
  );
  vi.stubEnv('UPSTREAM_ROUTES', '[]');
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${buyer},'owner@demo.invalid','-','admin'),(${tenant},${member},'user@demo.invalid','-','member')`
  );
  const admin = await issueSession(db, tenant, buyer),
    user = await issueSession(db, tenant, member);
  const add = {
    action: 'create',
    creationKey: randomUUID(),
    source,
    version: 0,
    name: '补发仓库',
    threshold: '0',
    enabled: true,
  };
  expect((await request(user, '/providers', add)).status).toBe(403);
  expect((await request(admin, '/providers', add)).status).toBe(200);
  expect((await request(admin, '/providers', add)).status).toBe(200);
  expect((await request(admin, '/providers', { source, action: 'archive', version: 1 })).status).toBe(200);
  expect((await request(admin, '/providers', { ...add, creationKey: randomUUID(), version: 2 })).status).toBe(
    200
  );
  const { sku } = await change(db, actor, {
    mode: 'create',
    item: { title: '补发卡', available: 3, price: '100', cost: '30' },
    codes: [randomUUID(), randomUUID(), randomUUID()],
  });
  await db.execute(sql`update offers set warranty_days=7 where tenant=${tenant}`);
  await post(db, tenant, 'fund', 'cash', `wallet:${member}`, 500n);
  const reserve = () => buy(db, customer, { requestId: randomUUID(), sku, expectedCents: '100' });
  const one = await reserve(),
    two = await reserve(),
    three = await reserve();
  await db.execute(
    sql`update inventory_batches set acquired_at=now()-interval '2 days',expires_at=now()-interval '1 day' where tenant=${tenant}`
  );
  expect((await request(admin, '/budget', { version: 0, cents: '200' })).status).toBe(200);
  await saveRule(db, actor, {
    sku,
    version: 0,
    choices: [{ source, remoteSku, enabled: true, priority: 10 }],
  });
  const gateway = vi.fn(async (_url: string, init: RequestInit) =>
    Response.json({
      requestId: JSON.parse(String(init.body)).requestId,
      order: { sku: remoteSku, price: '30', kind: 'card', id: randomUUID(), state: 'claimed' },
      delivery: randomUUID(),
    })
  );
  vi.stubGlobal('fetch', gateway);
  const code = randomUUID();
  expect(await (await request(admin, `/orders/${one.id}/manual`, { code, cost: '30' })).json()).toMatchObject(
    { status: 'delivered' }
  );
  expect(await reveal(db, tenant, member, one.id)).toBe(code);
  expect(await (await request(admin, `/orders/${two.id}/refund`, {})).json()).toMatchObject({
    status: 'refunded',
  });
  expect(await (await request(admin, `/orders/${three.id}/retry`, { source })).json()).toMatchObject({
    status: 'delivered',
  });
  const ticket = await openTicket(db, customer, {
    orderId: one.id,
    topic: 'after_sale',
    subject: '补发',
    body: '无法使用',
  });
  expect((await request(user, `/tickets/${ticket}/mail`)).status).toBe(403);
  expect(await (await request(admin, `/tickets/${ticket}/mail`)).json()).toMatchObject({
    info: { active: true, profit: '70' },
  });
  expect(await (await request(admin, `/tickets/${ticket}/replace`, { revision: 1 })).json()).toMatchObject({
    status: 'delivered',
  });
  expect(await reveal(db, tenant, member, one.id)).not.toBe(code);
  expect(await (await request(admin, `/tickets/${ticket}/mail`, {})).json()).toEqual({
    mailStatus: 'disabled',
  });
  expect(await (await request(admin, `/tickets/${ticket}/mail`)).json()).toMatchObject({
    info: { active: false, profit: '40', source },
  });
  expect(gateway).toHaveBeenCalledTimes(2);
});
