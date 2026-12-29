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

it('后台折扣券、批量卡密、审计与对账使用同一租户下的真实交易', async () => {
  const tenant = randomUUID(),
    sku = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant})`);
  const admin = await user(tenant, 'manager@test.dev', 'admin');
  const member = await user(tenant, 'buyer@test.dev', 'member');
  const get = (path: string, headers = admin.headers) => app.request(`/api/${path}`, { headers });
  const revoke = (id: string) =>
    app.request(`/api/manage/vouchers/${id}`, { method: 'DELETE', headers: admin.headers });
  for (const path of ['manage/coupons', 'manage/vouchers', 'finance/reconciliation?days=7']) {
    expect((await get(path, member.headers)).status).toBe(403);
  }
  await db.execute(
    sql`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'测试',501,100,1)`
  );
  const coupon = 'SAVE10';
  const created = await admin.send('manage/coupons', {
    code: coupon,
    label: '满五元减一成',
    value: '1000',
    minimum: '500',
    percent: true,
    limit: 0,
  });
  expect(created.status).toBe(200);
  const { id } = (await created.json()) as { id: string };
  expect(await (await get('manage/coupons')).json()).toMatchObject([{ id, bps: 1000, active: true }]);
  expect(await (await member.send('quote', { sku, coupon })).json()).toMatchObject({
    price: '451',
    pricing: { discount: '50' },
  });
  expect((await admin.send(`manage/coupons/${id}`, { revision: 0, active: false })).status).toBe(200);
  expect((await admin.send(`manage/coupons/${id}`, { revision: 0, active: true })).status).toBe(409);
  expect((await member.send('quote', { sku, coupon })).status).toBe(409);
  const issued = await admin.send('manage/vouchers', { cents: '210', count: 2, prefix: 'X-', note: '测试' });
  expect(issued.status).toBe(200);
  const { codes } = (await issued.json()) as { codes: string[] };
  expect(new Set(codes).size).toBe(2);
  expect((await member.send('redeem', { code: codes[0] })).status).toBe(200);
  const rows = (await (await get('manage/vouchers')).json()) as { id: string; redeemed: string | null }[];
  expect(rows).toHaveLength(2);
  for (const code of codes) expect(JSON.stringify(rows)).not.toContain(code);
  for (const row of rows) expect((await revoke(row.id)).status).toBe(row.redeemed ? 409 : 200);
  expect((await member.send('redeem', { code: codes[1] })).status).toBe(409);
  const statement = (await (await get('finance/reconciliation?days=7')).json()) as {
    daily: unknown[];
    checks: Record<string, number>;
  };
  expect(statement).toMatchObject({ snapshot: { others: '210' }, total: { cost: '210', profit: '-210' } });
  expect(statement.daily).toHaveLength(7);
  expect(Object.values(statement.checks)).toEqual(Array(10).fill(0));
  const day = (delta: number) => new Date(Date.now() + delta * 86400000).toISOString().slice(0, 10);
  const audit = (await (await get(`audit?from=${day(-1)}&to=${day(1)}&kind=cdks`)).json()) as {
    items: unknown[];
  };
  expect(audit.items).toHaveLength(4);
  expect(audit.items).toContainEqual(
    expect.objectContaining({ action: 'revokeVoucher', actor: admin.buyer })
  );
  const changes = await (await get(`audit?from=${day(-1)}&to=${day(1)}&action=disableCoupon`)).json();
  expect(changes).toMatchObject({ items: [{ target: id, actor: admin.buyer }] });
  for (const code of codes) expect(JSON.stringify(audit)).not.toContain(code);
});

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
    feeIncome: '0',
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

it('会员目录全店汇总、筛选及钱包流水仅可由本店管理员读取，旧版本调账不重扣', async () => {
  const tenant = randomUUID(),
    other = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${other},${other})`);
  const admin = await user(tenant, 'admin@test.dev', 'admin');
  const member = await user(tenant, 'member@test.dev', 'member');
  const outsider = await user(other, member.email, 'member');
  await post(db, tenant, 'voucher:trial', 'voucher_expense', `wallet:${member.buyer}`, 120n);
  await post(db, other, 'voucher:other', 'voucher_expense', `wallet:${outsider.buyer}`, 999n);
  const get = (path: string, headers = admin.headers) => app.request(`/api/finance/${path}`, { headers });
  for (const path of ['directory', 'cashflows', `directory/${member.buyer}`]) {
    expect((await get(path, member.headers)).status).toBe(403);
  }
  expect((await get(`directory/${outsider.buyer}`)).status).toBe(404);
  expect((await get('directory?size=101')).status).toBe(400);
  expect(await (await get('directory?role=member&q=MEMBER')).json()).toMatchObject({
    summary: { users: 2, members: 1, total: 1, wallet: '120', promo: '0' },
    rows: [{ buyer: member.buyer, version: 0, recharged: '120', wallet: '120' }],
  });
  expect(await (await get('cashflows')).json()).toMatchObject({
    tiers: [],
    deposits: [{ cents: '120', email: member.email }],
  });
  const cmd = {
    version: 0,
    email: member.email,
    requestId: randomUUID(),
    action: 'debit',
    cents: '20',
    reason: '撤销补差',
  };
  expect((await admin.send('finance/members', cmd)).status).toBe(200);
  expect((await admin.send('finance/members', cmd)).status).toBe(200);
  expect((await admin.send('finance/members', { ...cmd, requestId: randomUUID() })).status).toBe(409);
  expect(await (await get(`directory/${member.buyer}`)).json()).toMatchObject({
    account: { email: member.email, wallet: '100' },
    lines: [{ delta: '-20' }, { delta: '120' }],
  });
});
it('会员删除仅限本店管理员和无历史的空账号，删除同步撤销会话，配置按版本更新', async () => {
  const tenant = randomUUID(),
    other = randomUUID();
  await db.execute(sql`insert into tenants(tenant,slug) values(${tenant},${tenant}),(${other},${other})`);
  const admin = await user(tenant, 'admin@test.dev', 'admin');
  const member = await user(tenant, 'member@test.dev', 'member');
  const empty = await user(tenant, 'empty@test.dev', 'member');
  const outsider = await user(other, 'member@test.dev', 'member');
  const remove = (buyer: string, version = 0, headers = admin.headers) =>
    app.request(`/api/finance/directory/${buyer}`, {
      method: 'DELETE',
      headers,
      body: JSON.stringify({ version }),
    });
  expect((await remove(empty.buyer, 0, member.headers)).status).toBe(403);
  expect((await remove(outsider.buyer)).status).toBe(409);
  expect((await remove(admin.buyer)).status).toBe(409);
  expect((await remove(empty.buyer, 1)).status).toBe(409);
  await post(db, tenant, 'credit', 'cash', `wallet:${member.buyer}`, 100n);
  await post(db, tenant, 'debit', `wallet:${member.buyer}`, 'cash', 100n);
  expect((await remove(member.buyer)).status).toBe(409);
  expect((await remove(empty.buyer)).status).toBe(200);
  const replacement = await user(tenant, empty.email, 'member');
  expect(
    (
      await admin.send('finance/members', {
        email: empty.email,
        buyer: empty.buyer,
        version: 0,
        requestId: randomUUID(),
        action: 'credit',
        reason: '旧账号',
        cents: '1',
      })
    ).status
  ).toBe(409);
  expect((await replacement.read()).wallet).toBe('0');
  expect((await app.request('/api/auth/me', { headers: empty.headers })).status).toBe(401);
  expect((await app.request('/api/auth/me', { headers: member.headers })).status).toBe(200);
  const path = 'finance/refund-policy';
  const policy = { version: 0, mode: 'automatic' };
  expect((await member.send(path, policy)).status).toBe(403);
  expect(await (await admin.send(path, policy)).json()).toEqual({ mode: 'automatic', version: 1 });
  expect((await admin.send(path, policy)).status).toBe(409);
  expect(await (await app.request(`/api/${path}`, { headers: admin.headers })).json()).toEqual({
    mode: 'automatic',
    version: 1,
  });
});
