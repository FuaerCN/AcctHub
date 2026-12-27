import { generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { installReturns } from '../../apps/api/returns.ts';
import { inspect } from '../finance/reconcile.ts';
import { reports } from '../finance/reports.ts';
import { balance, post } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { alipaySource, epaySource, recoverChannelReturns } from './channels.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('仅限隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());
afterEach(() => {
  vi.unstubAllGlobals();
});

async function setup(provider: 'alipay' | 'epay') {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    admin = randomUUID(),
    id = randomUUID(),
    merchant = `m-${tenant}`,
    wallet = `wallet:${buyer}`;
  const trade = `2026${BigInt(`0x${randomUUID().replaceAll('-', '')}`)}`;
  const app = '2026000000000001',
    seller = trade.slice(-16),
    pid = trade.slice(-10),
    origin = 'https://pay.example.org';
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
 (${tenant},${buyer},'member@test.dev','member','测试'),(${tenant},${admin},'admin@test.dev','admin','测试')`);
  await db.execute(
    provider === 'alipay'
      ? sql`INSERT INTO alipay_topups(id,tenant,buyer,merchant,request_id,cents,state,trade_no,paid_at,app_id,seller_id)
 VALUES(${id},${tenant},${buyer},${merchant},${randomUUID()},501,'paid',${trade},now(),${app},${seller})`
      : sql`INSERT INTO epay_topups(id,tenant,buyer,merchant,request_id,cents,state,trade_no,paid_at,origin,pid,channel)
 VALUES(${id},${tenant},${buyer},${merchant},${randomUUID()},501,'paid',${trade},now(),${origin},${pid},'wxpay')`
  );
  await post(db, tenant, `${provider}:${id}`, `${provider}_clearance`, wallet, 501n);
  function mount(source: ReturnType<typeof alipaySource>) {
    const api = new Hono<{ Variables: { actor: Actor } }>();
    api.use('/api/*', async (c, next) => {
      c.set('actor', { tenant, buyer: admin, role: 'admin' });
      await next();
    });
    installReturns(api, db, [], [source]);
    return {
      list: () => api.request(`/api/returns?provider=${provider}`),
      send: (action = 'start') =>
        api.request(`/api/returns/${id}/${action}?provider=${provider}`, {
          method: 'POST',
          body: JSON.stringify({ reason: '测试退款' }),
        }),
    };
  }
  return {
    mount,
    tenant,
    id,
    wallet,
    trade,
    config: { tenant, merchant, active: true, origin, app, seller, pid },
  };
}

it('支付宝退款只发起一次，超时或错误金额只核对，原单复核确认后结清冻结款', async () => {
  const f = await setup('alipay');
  let amount = '5.02';
  const call = vi.fn(async (method: string, data: Record<string, string>) => {
    if (method === 'refund') throw new Error('模拟退款响应丢失');
    return { ...data, refund_amount: amount, refund_status: 'REFUND_SUCCESS' };
  });
  const source = alipaySource({ ...f.config, call, verify: () => false });
  const api = f.mount(source);
  expect(await (await api.list()).json()).toMatchObject({ enabled: true, items: [{ state: 'available' }] });
  expect((await f.mount({ ...source, payee: 'wrong' }).send()).status).toBe(409);
  await post(db, f.tenant, 'spent', f.wallet, 'other', 1n);
  expect((await api.send()).status).toBe(409);
  expect(call).not.toHaveBeenCalled();
  await post(db, f.tenant, 'restore', 'other', f.wallet, 1n);
  await Promise.all([api.send(), api.send()]);
  expect(call.mock.calls.filter(([method]) => method === 'refund')).toHaveLength(1);
  expect(call.mock.calls[0][1]).toMatchObject({ trade_no: f.trade, refund_amount: '5.01' });
  expect(await balance(db, f.tenant, f.wallet)).toBe(0n);
  expect(await balance(db, f.tenant, 'alipay_refund_pending')).toBe(501n);
  await db.execute(sql`UPDATE channel_returns SET next_check=now() WHERE topup=${f.id}`);
  amount = '5.01';
  await Promise.all([recoverChannelReturns(db, [source]), api.send('check')]);
  expect(await (await api.send()).json()).toEqual({ state: 'succeeded' });
  expect(await balance(db, f.tenant, 'alipay_clearance')).toBe(0n);
  expect((await inspect(db, f.tenant)).count).toBe(0);
  const day = (n: number) => new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
  expect((await reports(db, f.tenant, { from: day(-1), to: day(1) })).total).toMatchObject({
    returns: '501',
    profit: '0',
  });
});
it('易支付验签并核对原交易，明确失败只解冻一次', async () => {
  const f = await setup('epay');
  const keys = () => generateKeyPairSync('rsa', { modulusLength: 2048 });
  const platform = keys(),
    shop = keys();
  const source = epaySource({
    ...f.config,
    store: 'https://shop.example.org',
    privateKey: shop.privateKey,
    publicKey: platform.publicKey,
  });
  const api = f.mount(source);
  const canonical = (fields: Record<string, string>) =>
    Buffer.from(
      Object.keys(fields)
        .sort()
        .filter((k) => !['sign', 'sign_type'].includes(k))
        .map((k) => `${k}=${fields[k]}`)
        .join('&')
    );
  let signed = false,
    trade = 'wrong';
  const requests: Record<string, string>[] = [];
  vi.stubGlobal('fetch', async (url: string, init: { body: URLSearchParams }) => {
    const fields = Object.fromEntries(init.body);
    if (verify('RSA-SHA256', canonical(fields), shop.publicKey, Buffer.from(fields.sign, 'base64')))
      requests.push(fields);
    if (url.endsWith('/refund')) return Response.json({ code: 0 });
    const payload = {
      timestamp: fields.timestamp,
      sign_type: 'RSA',
      status: '0',
      code: '0',
      out_refund_no: fields.out_refund_no,
      refund_no: 'rf1',
      trade_no: trade,
      out_trade_no: f.id,
      money: '5.01',
    };
    return Response.json({
      ...payload,
      sign: signed ? sign('RSA-SHA256', canonical(payload), platform.privateKey).toString('base64') : 'bad',
    });
  });
  expect(await (await api.send()).json()).toEqual({ state: 'unknown' });
  expect(await (await api.send('check')).json()).toEqual({ state: 'unknown' });
  signed = true;
  expect(await (await api.send('check')).json()).toEqual({ state: 'unknown' });
  expect(await balance(db, f.tenant, f.wallet)).toBe(0n);
  trade = f.trade;
  await Promise.all([api.send('check'), api.send()]);
  expect(await (await api.send('check')).json()).toEqual({ state: 'failed' });
  expect(requests.filter((r) => r.money)).toHaveLength(1);
  expect(new Set(requests.map((r) => r.out_refund_no)).size).toBe(1);
  expect(await balance(db, f.tenant, f.wallet)).toBe(501n);
  expect((await inspect(db, f.tenant)).count).toBe(0);
});
