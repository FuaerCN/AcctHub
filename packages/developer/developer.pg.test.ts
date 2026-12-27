import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { createApp } from '../../apps/api/app.ts';
import { createTenant, issueSession } from '../identity/index.ts';
import { post } from '../ledger/index.ts';
import { base, operations, scope } from './contract.ts';

if (!process.env.ACCT_TEST_URL || !process.env.STORE_RUNTIME_PASSWORD)
  throw new Error('需要隔离数据库和受限账号');
const root = postgres(process.env.ACCT_TEST_URL, { max: 1 });
const target = new URL(process.env.ACCT_TEST_URL);
target.username = 'accthub_runtime';
target.password = process.env.STORE_RUNTIME_PASSWORD;
const cli = postgres(target.href, { max: 4 });
const app = createApp(drizzle(cli));
const db = drizzle(root);
afterAll(async () => {
  await cli.end();
  await root.end();
});
function client(key: string, prefix = base) {
  return (path: string, value?: object, method = value ? 'POST' : 'GET') =>
    app.request(`${prefix}/${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: value ? JSON.stringify(value) : undefined,
    });
}
async function fixture() {
  const admin = await createTenant(db, randomUUID(), 'admin@example.org', randomUUID());
  const tenant = admin.tenant,
    buyer = randomUUID();
  await root`INSERT INTO accounts(tenant,buyer,email,password_hash,role) VALUES(${tenant},${buyer},'dev@example.org','-','agent')`;
  const agent = client(await issueSession(db, tenant, buyer), '/api');
  const owner = client(await issueSession(db, tenant, admin.buyer), '/api');
  const create = async (sandbox: boolean, scopes: readonly string[] = scope.options) => {
    const response = await agent('developer', { label: '测试应用', sandbox, scopes });
    expect(response.status).toBe(200);
    return (await response.json()) as { id: string; key: string };
  };
  return { agent, owner, tenant, buyer, create };
}
it('生成契约覆盖全部操作，沙箱按应用隔离且无真实采购、凭证或履约事件', async () => {
  const { agent, owner, tenant, create } = await fixture();
  const spec = (await (await app.request(`${base}/openapi.json`)).json()) as {
    paths: Record<string, Record<string, { operationId: string }>>;
  };
  expect(
    Object.values(spec.paths)
      .flatMap((path) => Object.values(path).map((op) => op.operationId))
      .sort()
  ).toEqual([...operations].sort());
  expect((await owner('developer')).status).toBe(403);
  const readOnly = await create(true, ['catalog']);
  expect((await client(readOnly.key)('balance')).status).toBe(403);
  const issued = await create(true),
    api = client(issued.key);
  const { products } = (await (await api('products')).json()) as {
    products: { sku: string; price: string }[];
  };
  const order = { sku: products[0].sku, expectedCents: products[0].price, requestId: randomUUID() };
  expect(await (await api(`products/${order.sku}`)).json()).toMatchObject({ available: 100 });
  const [one, two] = await Promise.all([api('orders', order), api('orders', order)]);
  expect(one.status).toBe(200);
  const receipt = await one.json();
  expect(await two.json()).toEqual(receipt);
  expect(receipt).not.toHaveProperty('delivery');
  expect(await (await api('balance')).json()).toEqual({ currency: 'CNY', cents: '9900' });
  const path = `orders/${order.requestId}`;
  const other = await create(true);
  expect((await client(other.key)(path)).status).toBe(404);
  const newKey = (await (await agent(`developer/${issued.id}/rotate`, {})).json()) as { key: string };
  expect((await api(path)).status).toBe(401);
  expect(await (await client(newKey.key)(path)).json()).toEqual(receipt);
  expect((await agent(`developer/${issued.id}`, undefined, 'DELETE')).ok).toBe(true);
  expect((await client(newKey.key)(path)).status).toBe(401);
  expect(await root`SELECT FROM purchases WHERE tenant=${tenant}`).toHaveLength(0);
  expect(await root`SELECT FROM ledger_entries WHERE tenant=${tenant}`).toHaveLength(0);
  expect(await root`SELECT FROM hook_deliveries WHERE tenant=${tenant}`).toHaveLength(0);
  const overview = JSON.stringify(await (await agent('developer')).json());
  expect(overview).toContain(order.requestId);
  expect(overview).not.toContain(issued.key);
  expect(overview).not.toContain(readOnly.key);
});
it('正式应用复用分销交易，限制交付权限，撤销上级密钥立即阻止后续调用', async () => {
  const { agent, owner, tenant, buyer, create } = await fixture();
  await post(db, tenant, 'fund', 'cash', `wallet:${buyer}`, 1000n);
  const { sku } = (await (
    await owner('offers', { title: '授权', cost: '40', price: '100', available: 2 })
  ).json()) as { sku: string };
  expect((await agent('developer', { label: '未关联', sandbox: false, scopes: ['catalog'] })).status).toBe(
    409
  );
  const master = (await (await agent('agent/key', {})).json()) as { id: string };
  const current = await create(false),
    api = client(current.key);
  expect(
    (
      await owner(`manage/forms/${sku}`, {
        revision: 0,
        days: 3,
        fields: [{ label: '接收邮箱', kind: 'email', required: true, limit: 80, options: [] }],
      })
    ).status
  ).toBe(200);
  const item = (await (await api(`products/${sku}`)).json()) as { price: string };
  expect(item).toMatchObject({ form: { revision: 1, days: 3 } });

  const request = {
    sku,
    expectedCents: item.price,
    requestId: randomUUID(),
    form: { revision: 1, values: ['delivery@example.org'] },
  };
  expect((await api('orders', { ...request, form: undefined })).status).toBe(409);
  const [one, two] = await Promise.all([api('orders', request), api('orders', request)]);
  expect(one.status).toBe(200);
  const receipt = await one.json();
  expect(receipt).not.toHaveProperty('id');
  expect(JSON.stringify(receipt)).not.toContain('delivery@example.org');
  expect(
    (await api('orders', { ...request, form: { revision: 1, values: ['changed@example.org'] } })).status
  ).toBe(409);
  expect(await two.json()).toEqual(receipt);
  const path = `orders/${request.requestId}`;
  expect(await (await api(path)).json()).toMatchObject({
    payment: 'paid',
    fulfillment: 'claimed',
    refund: 'none',
  });
  expect((await api('orders', { ...request, expectedCents: '101' })).status).toBe(409);
  const { delivery } = (await (await api(`${path}/delivery`)).json()) as { delivery: string };
  expect(delivery).toBeTruthy();
  expect(JSON.stringify(receipt)).not.toContain(delivery);
  expect(await (await api(path)).text()).not.toContain(delivery);
  expect(await (await api('balance')).json()).toEqual({
    currency: 'CNY',
    cents: String(1000 - Number(item.price)),
  });
  const second = client((await create(false, ['order'])).key);
  expect((await second(path)).status).toBe(404);
  expect((await second(`${path}/delivery`)).status).toBe(403);
  expect((await api(`${path}/support`, { revision: 0, body: '需要帮助' })).status).toBe(200);
  expect(await (await api(`${path}/support`)).json()).toEqual({ revision: 1, state: 'message' });
  expect((await owner('finance/reversals', { id: delivery, reason: '撤销' })).status).toBe(200);
  expect(await (await api(path)).json()).toMatchObject({
    payment: 'refunded',
    fulfillment: 'revoked',
    refund: 'refunded',
  });
  expect(await (await api(`${path}/delivery`)).json()).toEqual({ delivery: null });
  expect(await (await api(`${path}/events`)).json()).toMatchObject({
    events: expect.arrayContaining([expect.objectContaining({ state: 'revoked' })]),
  });
  expect((await agent(`agent/key/${master.id}`, undefined, 'DELETE')).status).toBe(200);
  expect((await api('products')).status).toBe(401);
});
