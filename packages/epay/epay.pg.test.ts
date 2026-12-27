import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { installEpay, installEpayWebhook } from '../../apps/api/epay.ts';
import { inspect } from '../finance/reconcile.ts';
import { balance } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { gateways } from './index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());
afterEach(() => {
  vi.unstubAllGlobals();
});

function canonical(fields: Record<string, string | number>) {
  return Buffer.from(
    Object.keys(fields)
      .sort()
      .filter((k) => k !== 'sign' && k !== 'sign_type' && fields[k] !== '')
      .map((k) => `${k}=${fields[k]}`)
      .join('&')
  );
}
it('易支付 V2 订单隔离，同步回跳不入账，异步通知和主动查单只入账一次', async () => {
  const noTransport = vi.fn(async () => {
    throw new Error('不应调用网关');
  });
  vi.stubGlobal('fetch', noTransport);
  expect(gateways({})).toEqual([]);
  const keys = () =>
    generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });
  const platform = keys(),
    shop = keys();
  const tenant = randomUUID(),
    buyer = randomUUID(),
    other = randomUUID();
  const config = {
    tenant,
    merchant: `shop-${tenant}`,
    store: 'https://store.example.org',
    privateKey: shop.privateKey,
    publicKey: platform.publicKey,
    pid: '1001',
    origin: 'https://pay.example.org',
  };
  const secondShop = { ...config, tenant: other, merchant: `shop-${other}`, pid: '1002' };
  const load = (entries: object[]) => gateways({ EPAY_MERCHANTS: JSON.stringify(entries) });
  expect(() => load([config, { ...secondShop, tenant }])).toThrow();
  expect(() => load([config, { ...secondShop, merchant: config.merchant }])).toThrow();
  const all = load([config, secondShop]);
  const [g] = all;
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES (${tenant},${tenant})`);
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},'buyer@example.org','member','测试')`
  );
  const app = new Hono<{ Variables: { actor: Actor } }>();
  installEpayWebhook(app, db, all);
  app.use('/api/*', async (c, next) => {
    c.set('actor', { tenant: c.req.header('x-test-tenant') ?? tenant, buyer });
    await next();
  });
  installEpay(app, db, all);
  const requestId = randomUUID();
  const send = (cents = '501') =>
    app.request('/api/epay', {
      method: 'POST',
      body: JSON.stringify({ requestId, cents, channel: 'wxpay' }),
    });
  const { fields } = (await (await send()).json()) as { fields: Record<string, string> };
  expect(fields).toMatchObject({ money: '5.01', type: 'wxpay', pid: g.pid, param: 'CNY' });
  expect(verify('RSA-SHA256', canonical(fields), shop.publicKey, Buffer.from(fields.sign, 'base64'))).toBe(
    true
  );
  const id = fields.out_trade_no;
  expect(fields.notify_url).toBe(`${g.store}/api/webhooks/epay/${g.merchant}`);
  expect(fields.return_url).toBe(`${fields.notify_url}/return`);
  expect(await (await send()).json()).toMatchObject({ fields: { out_trade_no: id } });
  expect((await send('502')).status).toBe(409);
  const incoming = {
    out_trade_no: id,
    trade_no: '20269999000012345678',
    money: '5.01',
    param: 'CNY',
    type: 'wxpay',
    pid: g.pid,
    timestamp: String(Math.floor(Date.now() / 1000)),
  };
  const signature = (data: Record<string, string | number>) =>
    sign('RSA-SHA256', canonical(data), platform.privateKey).toString('base64');
  const notify = (fields: Record<string, string> = {}, route = g.merchant) => {
    const data = { ...incoming, trade_status: 'TRADE_SUCCESS', ...fields };
    return app.request(
      `/api/webhooks/epay/${route}?${new URLSearchParams({ ...data, sign_type: 'RSA', sign: signature(data) })}`
    );
  };
  expect((await app.request(`/api/webhooks/epay/${g.merchant}/return?out_trade_no=${id}`)).status).toBe(303);
  for (const field of ['pid', 'type', 'param', 'money', 'trade_status', 'timestamp'])
    expect((await notify({ [field]: 'invalid' })).status).toBe(400);
  expect((await notify({ pid: secondShop.pid }, secondShop.merchant)).status).toBe(400);
  expect(
    await (await app.request('/api/epay', { headers: { 'x-test-tenant': randomUUID() } })).json()
  ).toEqual({ enabled: false, items: [] });
  expect(
    (await app.request(`/api/epay/${id}/check`, { method: 'POST', headers: { 'x-test-tenant': other } }))
      .status
  ).toBe(404);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
  all[0] = { ...g, pid: '1003' };
  expect((await app.request(`/api/epay/${id}/check`, { method: 'POST' })).status).toBe(404);
  expect(
    (
      await app.request('/api/epay', {
        method: 'POST',
        body: JSON.stringify({ requestId: randomUUID(), cents: '501', channel: 'wxpay' }),
      })
    ).status
  ).toBe(409);
  expect(noTransport).not.toHaveBeenCalled();
  all[0] = { ...g, active: false };
  all.push({ ...g, merchant: randomUUID(), pid: '1003' });
  expect((await send()).status).toBe(409);
  const result = { ...incoming, pid: 1001, code: 0, status: 1 };
  let deliver!: (value: Response) => void;
  const transfer = new Promise<Response>((resolve) => {
    deliver = resolve;
  });
  const transport = vi.fn(() => transfer);
  vi.stubGlobal('fetch', transport);
  const lookup = app.request(`/api/epay/${id}/check`, { method: 'POST' });
  await vi.waitFor(() => expect(transport).toHaveBeenCalledTimes(1));
  const callbacks = [notify(), notify()];
  deliver(Response.json({ ...result, sign_type: 'RSA', sign: signature(result) }));
  const replies = await Promise.all([lookup, ...callbacks]);
  expect(replies.map((r) => r.status)).toEqual([200, 200, 200]);
  expect(await replies[1].text()).toBe('success');
  expect(transport).toHaveBeenCalledTimes(1);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(501n);
  expect((await inspect(db, tenant)).count).toBe(0);
});
