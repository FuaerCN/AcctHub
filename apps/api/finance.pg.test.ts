import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { walletPage } from '../../packages/finance/read.ts';
import { post } from '../../packages/ledger/index.ts';
import { createApp } from './app.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
const app = createApp(db);
afterAll(() => client.end());

async function user(tenant: string, email: string, role: string) {
  const token = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(token).digest('hex');
  const buyer = randomUUID();
  await db.execute(
    sql`INSERT INTO accounts(tenant,buyer,email,role,password_hash) VALUES(${tenant},${buyer},${email},${role},'测试')`
  );
  await db.execute(sql`INSERT INTO sessions VALUES(${digest},${tenant},${buyer},now()+interval '1 hour')`);
  const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' };
  const send = (path: string, input: object = {}) =>
    app.request(`/api/${path}`, { method: 'POST', headers, body: JSON.stringify(input) });
  const read = async () =>
    (await app.request('/api/finance', { headers })).json() as Promise<{
      wallet: string;
      withdrawable: string;
      withdrawals: Array<{ id: string; state: string }>;
      report?: unknown;
    }>;
  return { email, buyer, send, read, headers };
}

it('下单时确定分润，领取后结算。提现可驳回或核对打款，重放不重记', async () => {
  const tenant = randomUUID(),
    sku = randomUUID();
  await db.execute(sql`INSERT INTO tenants VALUES(${tenant},${tenant})`);
  const admin = await user(tenant, 'admin@test.dev', 'admin');
  const first = await user(tenant, 'one@test.dev', 'agent');
  const second = await user(tenant, 'two@test.dev', 'agent');
  const customer = await user(tenant, 'member@test.dev', 'member');
  const link = (email: string, parent: string | null, bps: number) =>
    admin.send('finance/relations', { email, parent, bps });
  expect((await customer.send('finance/relations')).status).toBe(403);
  expect((await link(customer.email, first.email, 2000)).status).toBe(200);
  expect((await link(first.email, second.email, 9000)).status).toBe(409);
  expect((await link(first.email, second.email, 1000)).status).toBe(200);
  expect((await link(second.email, first.email, 1000)).status).toBe(409);
  await db.execute(
    sql`INSERT INTO offers(tenant,sku,title,price,cost,available) VALUES(${tenant},${sku},'测试',200,100,1)`
  );
  await post(db, tenant, 'initial', 'cash', `wallet:${customer.buyer}`, 200n);
  const order = await customer.send('orders', { requestId: randomUUID(), sku, expectedCents: '200' });
  expect(order.status).toBe(200);
  const { id } = (await order.json()) as { id: string };
  expect((await link(customer.email, null, 0)).status).toBe(200);
  expect((await first.read()).wallet).toBe('0');
  expect((await customer.send(`orders/${id}/claim`)).status).toBe(200);
  expect(await first.read()).toMatchObject({ wallet: '20', withdrawable: '20' });
  expect((await second.read()).wallet).toBe('10');
  expect((await customer.read()).report).toBeUndefined();
  const request = { requestId: randomUUID(), cents: '20' };
  const both = await Promise.all([first.send('withdrawals', request), first.send('withdrawals', request)]);
  expect(both.map((x) => x.status)).toEqual([200, 200]);
  const [held] = (await first.read()).withdrawals;
  expect((await first.read()).wallet).toBe('0');
  expect((await admin.send(`withdrawals/${held.id}/reject`)).status).toBe(200);
  expect((await first.read()).wallet).toBe('20');
  const race = await Promise.all(
    [1, 2].map(() => first.send('withdrawals', { ...request, requestId: randomUUID() }))
  );
  expect(race.map((x) => x.status).sort()).toEqual([200, 409]);
  const [pending] = (await first.read()).withdrawals;
  const path = `withdrawals/${pending.id}`;
  expect((await first.send(`${path}/approve`)).status).toBe(403);
  expect((await admin.send(`${path}/pay`, { reference: 'r1' })).status).toBe(409);
  expect((await admin.send(`${path}/approve`)).status).toBe(200);
  for (const reference of ['r1', 'r1', 'r2']) {
    expect((await admin.send(`${path}/pay`, { reference })).status).toBe(reference === 'r1' ? 200 : 409);
  }
  expect((await admin.read()).report).toEqual({
    sales: '200',
    tierIncome: '0',
    cost: '100',
    commission: '30',
    profit: '70',
    issues: 0,
  });
});

it('钱包按时间和事件翻页，同一瞬间入账及翻页期间新增记录不会造成重叠或遗漏', async () => {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    actor = { tenant, buyer };
  const account = `wallet:${buyer}`;
  await db.execute(sql`insert into ledger_entries(tenant,event,debit,credit,cents,posted_at)
 select ${tenant},'test:'||i,'deposit',${account},2,transaction_timestamp() from generate_series(1,104) i`);
  const seen: string[] = [];
  let before: string | undefined;
  do {
    const page = await walletPage(db, actor, before);
    seen.push(...page.lines.map((line) => line.event));
    if (!before) await post(db, tenant, 'new', account, 'sales', 1n);
    before = page.next ?? undefined;
  } while (before && seen.length < 110);
  expect(seen.length).toBe(104);
  expect(new Set(seen).size).toBe(104);
  expect(seen).not.toContain('new');
  expect((await walletPage(db, actor)).lines[0].delta).toBe('-1');
  expect((await walletPage(db, { tenant, buyer: randomUUID() }, seen[0])).lines).toEqual([]);
});

it('会员调整幂等、越额扣减回滚、冻结恢复后旧会话仍失效', async () => {
  const tenant = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  const a = await user(tenant, 'owner@example.org', 'admin'),
    b = await user(tenant, 'member@example.org', 'member');
  const cmd = {
    email: b.email,
    requestId: randomUUID(),
    version: 0,
    action: 'credit',
    cents: '500',
    reason: '补发',
  };
  const path = 'finance/members';
  expect((await b.send(path, cmd)).status).toBe(403);
  const results = await Promise.all([a.send(path, cmd), a.send(path, cmd)]);
  expect(results.map((r) => r.status)).toEqual([200, 200]);
  expect((await b.read()).wallet).toBe('500');
  expect(
    (await a.send(path, { ...cmd, action: 'debit', version: 1, cents: '501', requestId: randomUUID() }))
      .status
  ).toBe(409);
  for (const [i, action] of ['freeze', 'resume'].entries()) {
    expect(
      (await a.send(path, { ...cmd, action, cents: '0', version: i + 1, requestId: randomUUID() })).status
    ).toBe(200);
    expect((await app.request('/api/auth/me', { headers: b.headers })).status).toBe(401);
  }
  expect(await a.read()).toMatchObject({ report: { issues: 0 } });
});
