import { randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import { Hono } from 'hono';
import postgres from 'postgres';
import Stripe from 'stripe';
import { afterAll, expect, it, vi } from 'vitest';
import { balance } from '../../packages/ledger/index.ts';
import { gateways } from '../../packages/payments/index.ts';
import { recoverTopups } from '../../packages/payments/recover.ts';
import type { Actor } from '../../packages/store/index.ts';
import { installPayments, installWebhook } from './payments.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());

it('充值网络中断可凭原请求号恢复，签名通知与主动核对并发只入账一次', async () => {
  const stripe = new Stripe(`sk_test_${randomBytes(24).toString('hex')}`);
  const secret = `whsec_${randomBytes(24).toString('hex')}`;
  const merchant = `acct_${randomBytes(12).toString('hex')}`;
  const account = vi
    .spyOn(stripe.accounts, 'retrieve')
    .mockResolvedValue({ id: merchant } as Awaited<ReturnType<typeof stripe.accounts.retrieve>>);
  const tenant = randomUUID();
  const g = { tenant, merchant, stripe, secret, live: false, origin: 'https://store.example.org' };
  const buyer = randomUUID(),
    requestId = randomUUID();
  await db.execute(sql`INSERT INTO tenants VALUES (${tenant},${tenant})`);
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,password_hash) VALUES(${tenant},${buyer},'user@example.org','测试')`
  );
  const app = new Hono<{ Variables: { actor: Actor } }>();
  const other = { ...g, tenant: randomUUID(), merchant: 'acct_other', secret: 'whsec_other' };
  installWebhook(app, db, [other, g]);
  app.use('/api/*', async (c, next) => {
    c.set('actor', { tenant, buyer });
    await next();
  });
  installPayments(app, db, [other, g]);
  const send = (cents = '500') =>
    app.request('/api/topups', { method: 'POST', body: JSON.stringify({ requestId, cents }) });
  const create = vi
    .spyOn(stripe.checkout.sessions, 'create')
    .mockRejectedValue(new Error('模拟渠道响应丢失'));
  const retrieve = vi
    .spyOn(stripe.checkout.sessions, 'retrieve')
    .mockRejectedValue(new Error('模拟查单超时'));
  expect((await send('499')).status).toBe(400);
  account.mockResolvedValueOnce({ id: other.merchant } as Awaited<
    ReturnType<typeof stripe.accounts.retrieve>
  >);
  expect((await send()).status).toBe(409);
  expect(create).not.toHaveBeenCalled();
  expect((await send()).status).toBe(503);
  const {
    items: [{ id, state }],
  } = (await (await app.request('/api/topups')).json()) as { items: { id: string; state: string }[] };
  expect(state).toBe('unknown');
  await expect(
    db.execute(sql`INSERT INTO topups(merchant,tenant,buyer,request_id,cents,live)
      VALUES(${other.merchant},${tenant},${buyer},${randomUUID()},500,false)`)
  ).rejects.toMatchObject({ cause: { code: '23505' } });
  const session = {
    object: 'checkout.session',
    id: `cs_test_${id}`,
    mode: 'payment',
    currency: 'cny',
    amount_total: 500,
    metadata: { merchant, tenant, buyer, topup: id },
    client_reference_id: id,
    livemode: false,
    status: 'open',
    payment_status: 'unpaid',
    payment_intent: null,
    url: 'https://checkout.stripe.com/c/test',
  };
  type Session = Awaited<ReturnType<typeof stripe.checkout.sessions.retrieve>>;
  create.mockResolvedValueOnce(session as unknown as Session);
  expect((await send()).status).toBe(200);
  expect(create.mock.calls[0]).toEqual(create.mock.calls[1]);
  expect((await send('501')).status).toBe(409);
  const paid = {
    ...session,
    status: 'complete',
    payment_status: 'paid',
    payment_intent: `pi_${id}`,
    url: null,
  };
  const callback = (object: object, valid = true, type = 'checkout.session.completed', target = merchant) => {
    const payload = JSON.stringify({
      id: `evt_${randomUUID()}`,
      object: 'event',
      type,
      livemode: false,
      data: { object },
    });
    const signature = stripe.webhooks.generateTestHeaderString({ payload, secret });
    return app.request(`/api/webhooks/stripe/${target}`, {
      method: 'POST',
      body: payload,
      headers: { 'stripe-signature': valid ? signature : 'invalid' },
    });
  };
  expect((await callback(paid, false)).status).toBe(400);
  expect((await callback(paid, true, undefined, other.merchant)).status).toBe(400);
  expect((await callback({ ...paid, metadata: { ...paid.metadata, merchant: other.merchant } })).status).toBe(
    409
  );
  type Remote = Awaited<ReturnType<typeof stripe.checkout.sessions.retrieve>>;
  retrieve.mockResolvedValue(paid as unknown as Remote);
  expect((await callback({ ...paid, amount_total: 600 })).status).toBe(409);
  expect((await callback({ ...paid, currency: 'usd' })).status).toBe(409);
  expect((await callback({ ...paid, metadata: { ...paid.metadata, buyer: randomUUID() } })).status).toBe(409);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
  const check = () => app.request(`/api/topups/${id}/check`, { method: 'POST' });
  retrieve.mockRejectedValueOnce(new Error('模拟超时'));
  expect((await check()).status).toBe(503);
  retrieve.mockResolvedValueOnce(paid as unknown as Session);
  await db.execute(sql`update topups set next_check=now()-interval '1 second' where id=${id}`);
  retrieve.mockResolvedValue(paid as unknown as Session);
  expect(await recoverTopups(db, other)).toBe(0);
  expect(await recoverTopups(db, { ...g, merchant: other.merchant })).toBe(0);
  const [checks, ...results] = await Promise.all([
    recoverTopups(db, g),
    check(),
    callback(paid),
    callback(paid),
  ]);
  expect(checks).toBeLessThanOrEqual(8);
  expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
  expect((await callback({ ...session, status: 'expired' }, true, 'checkout.session.expired')).status).toBe(
    200
  );
  expect(await (await check()).json()).toMatchObject({ state: 'paid' });
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(500n);
});

it('独立商户配置不允许共享标识、密钥或租户', () => {
  const entry = () => ({
    tenant: randomUUID(),
    merchant: `acct_${randomBytes(8).toString('hex')}`,
    secretKey: `sk_test_${randomBytes(24).toString('hex')}`,
    webhookSecret: `whsec_${randomBytes(24).toString('hex')}`,
    origin: 'https://shop.example.org',
  });
  const a = entry(),
    b = entry();
  expect(gateways('')).toHaveLength(0);
  expect(gateways(JSON.stringify([a, b]))).toHaveLength(2);
  for (const key of ['tenant', 'merchant', 'secretKey', 'webhookSecret'] as const)
    expect(() => gateways(JSON.stringify([a, { ...b, [key]: a[key] }]))).toThrow('STRIPE_MERCHANTS');
});
