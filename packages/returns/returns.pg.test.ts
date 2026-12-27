import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import Stripe from 'stripe';
import { afterAll, expect, it, vi } from 'vitest';
import { installReturns } from '../../apps/api/returns.ts';
import { inspect } from '../finance/reconcile.ts';
import { reports } from '../finance/reports.ts';
import { balance, post } from '../ledger/index.ts';
import type { Actor } from '../store/index.ts';
import { recoverReturns } from './index.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());

async function fixture() {
  const stripe = new Stripe(`sk_test_${randomBytes(24).toString('hex')}`);
  const merchant = `acct_${randomBytes(12).toString('hex')}`;
  vi.spyOn(stripe.accounts, 'retrieve').mockResolvedValue({ id: merchant } as Awaited<
    ReturnType<typeof stripe.accounts.retrieve>
  >);
  const tenant = randomUUID();
  const g = {
    tenant,
    merchant,
    stripe,
    secret: 'synthetic',
    live: false,
    origin: 'https://shop.example.org',
  };
  const buyer = randomUUID(),
    admin = randomUUID(),
    id = randomUUID();
  await db.execute(sql`INSERT INTO tenants(tenant,slug) VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES
  (${tenant},${buyer},'member@test.dev','member','测试'),(${tenant},${admin},'admin@test.dev','admin','测试')`);
  const pi = `pi_${id}`;
  await db.execute(sql`INSERT INTO topups(merchant,id,tenant,buyer,request_id,cents,live,state,payment_id,session_id,paid_at)
 VALUES(${merchant},${id},${tenant},${buyer},${randomUUID()},500,false,'paid',${pi},${`cs_${id}`},now())`);
  const wallet = `wallet:${buyer}`;
  await post(db, tenant, `topup:${id}`, 'stripe_clearance', wallet, 500n);
  const app = new Hono<{ Variables: { actor: Actor } }>();
  app.use('/api/*', async (c, next) => {
    c.set(
      'actor',
      c.req.header('member') ? { tenant, buyer, role: 'member' } : { tenant, buyer: admin, role: 'admin' }
    );
    await next();
  });
  installReturns(app, db, [g]);
  const send = (action = 'start', input: object = { reason: '入账核对后退回' }) =>
    app.request(`/api/returns/${id}/${action}`, { method: 'POST', body: JSON.stringify(input) });
  const data = {
    id: `re_${id}`,
    object: 'refund',
    amount: 500,
    currency: 'cny',
    payment_intent: pi,
    status: 'succeeded',
    metadata: { merchant, tenant, buyer, topup: id },
  };
  type Receipt = Awaited<ReturnType<typeof stripe.refunds.retrieve>>;
  type Page = Awaited<ReturnType<typeof stripe.refunds.list>>;
  const page = (rows: unknown[]) => ({ data: rows, has_more: false }) as unknown as Page;
  const create = vi.spyOn(stripe.refunds, 'create').mockResolvedValue(data as unknown as Receipt);
  const retrieve = vi.spyOn(stripe.refunds, 'retrieve').mockResolvedValue(data as unknown as Receipt);
  const list = vi.spyOn(stripe.refunds, 'list').mockResolvedValue(page([]));
  return {
    tenant,
    id,
    g,
    wallet,
    app,
    send,
    create,
    retrieve,
    list,
    page,
    data,
    receipt: (extra: object) => ({ ...data, ...extra }) as unknown as Receipt,
  };
}

it('余额不足和超额拒绝，不发送退款。并发整笔退款仅调用渠道一次并独立复核', async () => {
  const f = await fixture();
  expect((await f.app.request('/api/returns', { headers: { member: '1' } })).status).toBe(403);
  expect((await f.send('start', { reason: '超额', amount: '501' })).status).toBe(400);
  await post(db, f.tenant, 'spend', f.wallet, 'other', 1n);
  expect((await f.send()).status).toBe(409);
  expect(f.create).not.toHaveBeenCalled();
  await post(db, f.tenant, 'restore', 'other', f.wallet, 1n);
  const results = await Promise.all([f.send(), f.send()]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(f.retrieve).toHaveBeenCalledTimes(1);
  expect(await (await f.send('check')).json()).toEqual({ state: 'succeeded' });
  expect(await balance(db, f.tenant, f.wallet)).toBe(0n);
  expect(await balance(db, f.tenant, 'stripe_clearance')).toBe(0n);
  expect((await inspect(db, f.tenant)).count).toBe(0);
  const from = new Date(Date.now() - 86400000).toISOString().slice(0, 10),
    to = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  expect((await reports(db, f.tenant, { from, to })).total).toMatchObject({
    topups: '500',
    returns: '500',
    profit: '0',
  });
});

it('未知结果仅复核，金额不符不放款，后台查到明确失败才解冻一次', async () => {
  const f = await fixture();
  f.create.mockRejectedValueOnce(new Error('模拟响应丢失'));
  expect(await (await f.send()).json()).toEqual({ state: 'unknown' });
  expect(await (await f.send()).json()).toEqual({ state: 'unknown' });
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(await balance(db, f.tenant, f.wallet)).toBe(0n);
  f.list.mockResolvedValueOnce(f.page([f.receipt({ amount: 501 })]));
  expect((await f.send('check')).status).toBe(409);
  f.list.mockResolvedValueOnce(
    f.page([f.receipt({ metadata: { ...f.data.metadata, merchant: 'acct_wrong' } })])
  );
  expect((await f.send('check')).status).toBe(409);
  await db.execute(sql`UPDATE stripe_returns SET next_check=now() WHERE topup=${f.id}`);
  expect(await recoverReturns(db, { ...f.g, merchant: 'acct_wrong' })).toBe(0);
  f.list.mockResolvedValueOnce(f.page([f.receipt({ status: 'pending' })]));
  expect(await (await f.send('check')).json()).toEqual({ state: 'pending' });
  await db.execute(sql`UPDATE stripe_returns SET next_check=now() WHERE topup=${f.id}`);
  f.retrieve.mockResolvedValueOnce(f.receipt({ status: 'failed' }));
  await recoverReturns(db, f.g);
  expect(await (await f.send()).json()).toEqual({ state: 'failed' });
  expect(f.create).toHaveBeenCalledTimes(1);
  expect(await balance(db, f.tenant, f.wallet)).toBe(500n);
  expect((await inspect(db, f.tenant)).count).toBe(0);
});
