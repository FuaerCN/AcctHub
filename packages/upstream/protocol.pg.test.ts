import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, expect, it, vi } from 'vitest';
import { installIdentity } from '../../apps/api/identity.ts';
import { installUpstream } from '../../apps/api/upstream.ts';
import { issueSession } from '../identity/index.ts';
import { balance } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';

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

it('多协议合并去重后限制余额和额度，模板按原号恢复，云枢核对实时价格与上限', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    sku = randomUUID(),
    other = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  await db.execute(
    sql`insert into accounts(tenant,buyer,email,role,password_hash) values(${tenant},${buyer},'admin@test.local','admin','-')`
  );
  await db.execute(sql`insert into offers(tenant,sku,title,price,cost,available,kind) values
 (${tenant},${sku},'A',300,150,0,'card'),(${tenant},${other},'B',300,150,0,'card')`);
  const token = await issueSession(db, tenant, buyer);
  const json = {
    tenant,
    id: 'mapped',
    protocol: 'json',
    origin: 'https://demo.invalid',
    key: randomBytes(16).toString('hex'),
    mapping: {
      paths: { products: '/goods', order: '/purchase', lookup: '/query', balance: '/funds' },
      request: { id: 'reference', price: 'limit', sku: 'product' },
      products: { rows: 'data.list', sku: 'product', price: 'amount', title: 'name', available: 'count' },
      balance: 'data.cash',
      receipt: {
        requestId: 'data.reference',
        sku: 'data.product',
        price: 'data.amount',
        id: 'data.id',
        state: 'data.status',
        delivery: 'data.content',
        paid: 'OK',
      },
    },
  };
  const yun = {
    tenant,
    id: 'yun',
    protocol: 'yunshu',
    origin: 'https://yunshutoken.com',
    key: `ysu_${randomUUID()}`,
    skus: ['card-A'],
    ceilingCents: 150,
  };
  vi.stubEnv('UPSTREAM_SOURCES', JSON.stringify([json, yun]));
  vi.stubEnv(
    'UPSTREAM_ROUTES',
    JSON.stringify([
      {
        tenant,
        sku,
        choices: [
          { source: 'mapped', remoteSku: 'A' },
          { source: 'mapped', remoteSku: 'A' },
          { source: 'yun', remoteSku: 'card-A' },
        ],
      },
    ])
  );
  let reference = '',
    ordered = 0,
    price = '1.51';
  const deliver = randomUUID();
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      const path = new URL(url).pathname;
      if (path === '/goods')
        return Response.json({
          data: { list: [{ product: 'A', amount: '150', count: 3, name: '上游示例' }] },
        });
      if (path === '/funds') return Response.json({ data: { cash: '300' } });
      if (path === '/purchase') {
        const body = JSON.parse(String(init.body));
        reference = body.reference;
        ordered++;
        throw new Error('请求超时');
      }
      if (path === `/query/${reference}`)
        return Response.json({
          data: { reference, product: 'A', amount: '150', id: 'ORDER-1', status: 'OK', content: deliver },
        });
      const ok = (data: unknown) => Response.json({ code: 200, data });
      if (path === '/partner/v1/items')
        return ok([
          {
            children: [{ code: 'card-A', name: '上游卡', user_price: 1.5, stock: 4, status: 1, minimum: 1 }],
          },
        ]);
      if (path === '/partner/v1/connect') return ok({ balance: 3.01 });
      if (path === '/partner/v1/stock') return ok({ stock: '2' });
      if (path === '/partner/v1/quote') return ok({ currency_code: 'CNY', price });
      if (path === '/partner/v1/order') {
        ordered++;
        if (
          !(init.body instanceof URLSearchParams) ||
          init.body.get('shared_code') !== 'card-A' ||
          !init.body.get('request_no')
        )
          throw new Error('缺少字段');
        return ok({ tradeNo: '1234567', status: 1, amount: '1.5', secret: randomUUID() });
      }
      throw new Error('未知路径');
    })
  );
  await request(token, '/budget', { cents: '500', version: 0 });
  const estimate = async () => await (await request(token, '/availability')).json();
  expect(await estimate()).toMatchObject({ rows: [{ sku, purchasable: 3, local: 0 }] });
  await request(token, '/budget', { cents: '900', version: 1 });
  expect(await estimate()).toMatchObject({ rows: [{ sku, purchasable: 4, local: 0 }] });
  const cmd = { requestId: randomUUID(), source: 'mapped', sku, remoteSku: 'A', cents: '150' };
  expect(await (await request(token, '', cmd)).json()).toMatchObject({ state: 'unknown' });
  expect(await estimate()).toMatchObject({ rows: [{ sku, purchasable: 0 }] });
  expect(await (await request(token, '', cmd)).json()).toMatchObject({ state: 'imported' });
  expect(ordered).toBe(1);
  const buy = (product = other) =>
    request(token, '', { ...cmd, sku: product, requestId: randomUUID(), source: 'yun', remoteSku: 'card-A' });
  expect(await (await buy()).json()).toMatchObject({ state: 'rejected' });
  expect(ordered).toBe(1);
  price = '1.50';
  // 两笔并发采购收到同一流水，即便交付内容不同，也只能有一笔入库。
  const responses = await Promise.all([buy(), buy(sku)]);
  const results = await Promise.all(responses.map((response) => response.json()));
  expect(results.map((row) => row.state).sort()).toEqual(['imported', 'review']);
  expect(ordered).toBe(3);
  expect(await (await request(token, '')).json()).toMatchObject({ budget: { spent: '300', held: '150' } });
  expect(await balance(db, tenant, 'upstream_wallet')).toBe(300n);
  const snapshot = await (await request(token, '')).text();
  for (const value of [deliver, json.key, yun.key]) expect(snapshot).not.toContain(value);
});
