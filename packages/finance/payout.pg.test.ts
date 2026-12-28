import { randomUUID } from 'node:crypto';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, afterEach, expect, it, vi } from 'vitest';
import { balance, post } from '../ledger/index.ts';
import { FinanceConflict, requestWithdrawal, review } from './index.ts';
import { reconcilePayouts, sendPayout } from './payout.ts';
import { finance } from './read.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL),
  db = drizzle(client);
afterAll(() => client.end());
afterEach(() => vi.unstubAllEnvs());

async function fixture() {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    admin = { tenant, buyer: randomUUID(), role: 'admin' };
  const recipient = `verified_${randomUUID()}`,
    merchant = 'test',
    url = 'https://test.invalid',
    token = randomUUID();
  const configure = (recipient: string) =>
    vi.stubEnv(
      'PAYOUT_GATEWAYS',
      JSON.stringify([{ tenant, merchant, url, token, beneficiaries: [{ buyer, recipient }] }])
    );
  configure(recipient);
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values(${tenant},${buyer},'agent@test.local','-','agent'),(${tenant},${admin.buyer},'admin@test.local','-','admin')`;
  await post(db, tenant, 'seed', 'commission', `wallet:${buyer}`, 500n);
  await requestWithdrawal(db, { tenant, buyer }, randomUUID(), 500n);
  const [{ id }] = await client<{ id: string }[]>`select id from withdrawals where tenant=${tenant}`;
  const payload = { tenant, merchant, recipient, id, cents: '500', currency: 'CNY' };
  return { tenant, buyer, admin, id, configure, payload, url };
}

it('人工审批后才能确认，映射变动、暂停和手工打款均被拦截，超时仅按原号查询', async () => {
  const { tenant, buyer, admin, id, configure, payload, url } = await fixture();
  let sent: unknown;
  let sends = 0,
    checks = 0,
    paid = false;
  const reference = randomUUID();
  const gateway: typeof fetch = async (input, init) => {
    if (init?.method === 'POST') {
      sends++;
      sent = {
        input,
        key: new Headers(init.headers).get('Idempotency-Key'),
        payload: JSON.parse(String(init.body)),
      };
      throw new Error('合成超时');
    }
    expect(input).toBe(`${url}/payouts/${id}`);
    expect(init?.method).toBe('GET');
    checks++;
    return Response.json({
      ...payload,
      recipient: paid ? payload.recipient : 'other',
      state: 'paid',
      reference,
    });
  };
  const send = () => sendPayout(db, admin, id, '500', gateway);
  await expect(send()).rejects.toThrow(FinanceConflict);
  expect(await review(db, admin, id, 'approve', null)).toBe(true);
  await expect(review(db, admin, id, 'pay', 'manual')).rejects.toThrow(FinanceConflict);
  configure('replaced');
  await expect(send()).rejects.toThrow(FinanceConflict);
  configure(payload.recipient);
  await client`update tenants set paused=true where tenant=${tenant}`;
  await expect(send()).rejects.toThrow();
  await client`update tenants set paused=false where tenant=${tenant}`;
  await expect(sendPayout(db, admin, id, '499', gateway)).rejects.toThrow(FinanceConflict);
  expect(sends).toBe(0);
  const results = await Promise.allSettled([send(), send(), send()]);
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  expect(sends).toBe(1);
  expect(checks).toBe(1);
  expect(sent).toEqual({ input: `${url}/payouts`, key: id, payload });
  await expect(review(db, admin, id, 'reject', null)).rejects.toThrow(FinanceConflict);
  expect(await balance(db, tenant, 'payout_pending')).toBe(500n);
  const data = await finance(db, admin);
  expect(data.withdrawals[0]).not.toHaveProperty('recipient');
  expect(JSON.stringify(data)).not.toContain(payload.recipient);
  expect(data.withdrawals[0]).toMatchObject({ gateway: 'unknown', state: 'approved' });
  paid = true;
  await client`update payout_requests set next_check=now() where id=${id}`;
  await Promise.all([reconcilePayouts(db, gateway), reconcilePayouts(db, gateway)]);
  expect(sends).toBe(1);
  expect(checks).toBe(2);
  expect((await finance(db, admin)).withdrawals[0]).toMatchObject({
    gateway: 'paid',
    state: 'paid',
    reference,
  });
  expect(await balance(db, tenant, 'payout_pending')).toBe(0n);
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(0n);
});
it('只接受查单终态，明确失败才释放余额；未提交可撤销', async () => {
  const { tenant, buyer, admin, id, payload } = await fixture();
  await review(db, admin, id, 'approve', null);
  await sendPayout(db, admin, id, '500', async (_, init) =>
    Response.json(
      init?.method === 'GET'
        ? { ...payload, state: 'failed', reference: null }
        : { ...payload, state: 'paid', reference: randomUUID() }
    )
  );
  expect((await finance(db, admin)).withdrawals[0]).toMatchObject({ gateway: 'failed', state: 'rejected' });
  expect(await balance(db, tenant, `wallet:${buyer}`)).toBe(500n);
  const other = await fixture();
  await review(db, other.admin, other.id, 'approve', null);
  await review(db, other.admin, other.id, 'reject', null);
  expect((await finance(db, other.admin)).withdrawals[0]).toMatchObject({
    gateway: 'cancelled',
    state: 'rejected',
  });
});
