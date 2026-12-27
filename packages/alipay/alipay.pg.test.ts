import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { AlipaySdk } from 'alipay-sdk';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { installAlipay, installAlipayWebhook } from '../../apps/api/alipay.ts';
import { inspect } from '../finance/reconcile.ts';
import { balance } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { merchant } from './gateway.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());
afterEach(() => {
  vi.restoreAllMocks();
});

it('当面付未配置禁用，验签与主动查单只确认同一笔本币收款', async () => {
  expect(merchant({})).toBeUndefined();
  const { privateKey, publicKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });
  const g = merchant({
    ALIPAY_PRIVATE_KEY: privateKey,
    ALIPAY_PUBLIC_KEY: publicKey,
    ALIPAY_APP_ID: '2026999900000001',
    ALIPAY_SELLER_ID: '2088999900000001',
    STORE_ORIGIN: 'https://store.example.org',
  });
  if (!g) throw new Error('模拟配置无效');
  const tenant = randomUUID(),
    buyer = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES (${tenant},${tenant})`);
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},'buyer@example.org','member','测试')`
  );
  const app = new Hono<{ Variables: { actor: Actor } }>();
  installAlipayWebhook(app, db, g);
  app.use('/api/*', async (c, next) => {
    c.set('actor', { tenant, buyer });
    await next();
  });
  installAlipay(app, db, g);
  const send = (requestId: string, cents = '501') =>
    app.request('/api/alipay', { method: 'POST', body: JSON.stringify({ requestId, cents }) });
  const success = { trade_status: 'TRADE_SUCCESS', total_amount: '5.01', trade_no: '20269999000012345678' };
  const call = vi.spyOn(AlipaySdk.prototype, 'curl').mockImplementation(async (_method, path, opts) => {
    if (!opts?.body) throw new Error('缺少请求体');
    const { out_trade_no } = opts.body as { out_trade_no: string };
    return {
      data: path.endsWith('precreate')
        ? { out_trade_no, qr_code: 'https://qr.alipay.com/test' }
        : { ...success, out_trade_no },
      responseHttpStatus: 200,
      traceId: 'test',
    };
  });
  const requestId = randomUUID();
  const first = await send(requestId);
  expect(first.status).toBe(200);
  const { id } = (await first.json()) as { id: string };
  expect(await (await send(requestId)).json()).toMatchObject({ id, state: 'pending' });
  expect((await send(requestId, '901')).status).toBe(409);
  expect(call).toHaveBeenCalledTimes(1);
  expect(call).toHaveBeenCalledWith('POST', '/v3/alipay/trade/precreate', {
    body: expect.objectContaining({
      notify_url: 'https://store.example.org/api/webhooks/alipay',
      seller_id: g.seller,
      total_amount: '5.01',
    }),
  });
  const callback = (override: Record<string, string> = {}, valid = true) => {
    const params = { out_trade_no: id, app_id: g.app, seller_id: g.seller, ...success, ...override };
    const payload = Object.entries(params)
      .sort(([a], [b]) => (a < b ? -1 : 1))
      .map(([k, v]) => `${k}=${v}`)
      .join('&');
    const signature = sign('RSA-SHA256', Buffer.from(payload), privateKey).toString('base64');
    return app.request('/api/webhooks/alipay', {
      method: 'POST',
      body: new URLSearchParams({ ...params, sign_type: 'RSA2', sign: valid ? signature : 'invalid' }),
    });
  };
  expect((await callback({}, false)).status).toBe(400);
  expect((await callback({ seller_id: '2088999900000002' })).status).toBe(400);
  expect((await callback({ total_amount: '5.02' })).status).toBe(400);
  expect((await callback({ trans_currency: 'USD' })).status).toBe(400);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
  const results = await Promise.all([
    app.request(`/api/alipay/${id}/check`, { method: 'POST' }),
    callback(),
    callback(),
  ]);
  expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
  expect(await results[1].text()).toBe('success');
  const second = (await (await send(randomUUID())).json()) as { id: string };
  expect((await callback({ out_trade_no: second.id })).status).toBe(400);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(501n);
  expect((await inspect(db, tenant)).count).toBe(0);
});
