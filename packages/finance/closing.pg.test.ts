import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { balance, post } from '../ledger/index.ts';
import { checkPeriod, closing, history } from './closing.ts';
import { inspect } from './reconcile.ts';
import { reports } from './reports.ts';
import { reverse } from './reversals.ts';
import { compare, statement } from './statements.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL),
  db = drizzle(client);
afterAll(() => client.end());

async function fixture() {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    admin = { tenant, buyer: randomUUID() };
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into accounts(tenant,buyer,email,password_hash,role) values
 (${tenant},${buyer},'test@example.org','-','member'),(${tenant},${admin.buyer},'admin@example.org','-','admin')`;
  return { tenant, buyer, admin, wallet: `wallet:${buyer}` };
}

it('四渠道真实表按支付日、退款日分别关账，缺单和渠道修订阻止结账，并发只能成功一次', async () => {
  const { tenant, buyer, wallet, admin } = await fixture(),
    actor = admin.buyer;
  const first = { from: '2024-01-31', to: '2024-02-01', close: true },
    second = { from: first.to, to: '2024-03-01', close: true };
  const paid = '2024-01-31T23:59:59Z',
    returned = '2024-02-01T00:00:00Z';
  const payments = [],
    refunds = [];
  for (const channel of ['stripe', 'epay', 'alipay', 'usdt'] as const) {
    const id = randomUUID(),
      trade = randomUUID(),
      refund = randomUUID();
    const merchant =
      channel === 'stripe' ? `acct_${id.replaceAll('-', '')}` : channel === 'usdt' ? 'TRC20' : id;
    if (channel === 'stripe') {
      await client`insert into topups(id,tenant,buyer,request_id,cents,live,state,merchant,payment_id,session_id,paid_at)
   values(${id},${tenant},${buyer},gen_random_uuid(),500,false,'paid',${merchant},${trade},${id},${paid})`;
      await client`insert into stripe_returns(topup,tenant,buyer,actor,cents,live,merchant,payment_id,reason,state,refund_id,resolved_at)
   values(${id},${tenant},${buyer},${actor},500,false,${merchant},${trade},'测试','succeeded',${refund},${returned})`;
    } else if (channel === 'usdt') {
      await client`insert into usdt_topups(id,tenant,buyer,request_id,network,address,contract,required,units,rate,cents,state,hash,event_index,confirmations,created_at,transferred_at,reviewer,reviewed_at)
   values(${id},${tenant},${buyer},gen_random_uuid(),'TRC20','测试','测试',10,10000,50000,500,'paid',${trade},0,10,${paid},${paid},${actor},${paid})`;
      await client`insert into usdt_returns(topup,tenant,buyer,actor,cents,network,origin,state,hash,event_index,resolved_at)
   values(${id},${tenant},${buyer},${actor},500,'TRC20','测试','paid',${refund},1,${returned})`;
    } else {
      if (channel === 'alipay')
        await client`insert into alipay_topups(id,tenant,buyer,request_id,app_id,seller_id,cents,state,merchant,trade_no,paid_at)
   values(${id},${tenant},${buyer},gen_random_uuid(),${id},${id},500,'paid',${merchant},${trade},${paid})`;
      else
        await client`insert into epay_topups(id,tenant,buyer,request_id,origin,pid,channel,cents,state,merchant,trade_no,paid_at)
   values(${id},${tenant},${buyer},gen_random_uuid(),'https://test.invalid',${id},'wxpay',500,'paid',${merchant},${trade},${paid})`;
      await client`insert into channel_returns(provider,topup,tenant,buyer,actor,merchant,cents,trade_no,reason,state,refund_id,resolved_at)
    values(${channel},${id},${tenant},${buyer},${actor},${merchant},500,${trade},'测试','succeeded',${refund},${returned})`;
    }
    const prefix = channel === 'stripe' ? 'return' : channel,
      clear = `${channel}_clearance`,
      pending = `${channel}_refund_pending`;
    await client`insert into ledger_entries(tenant,event,debit,credit,cents,posted_at) values
   (${tenant},${`${channel === 'stripe' ? 'topup' : channel}:${id}`},${clear},${wallet},500,${paid}),
   (${tenant},${`${prefix}_hold:${id}`},${wallet},${pending},500,${returned}),
   (${tenant},${`${prefix}_paid:${id}`},${pending},${clear},500,${returned})`;
    const data = { tenant, channel, complete: true };
    payments.push(
      statement.parse({
        ...data,
        day: first.from,
        rows: [
          { merchant, kind: 'payment', receipt: channel === 'usdt' ? `${trade}:0` : trade, cents: '500' },
        ],
      })
    );
    refunds.push(
      statement.parse({
        ...data,
        day: second.from,
        rows: [
          { merchant, kind: 'refund', receipt: channel === 'usdt' ? `${refund}:1` : refund, cents: '500' },
        ],
      })
    );
  }
  expect(await checkPeriod(db, admin, first)).toMatchObject({ outcome: 'blocked', issues: 4 });
  for (const input of [...payments, ...refunds]) expect(await compare(db, input, actor)).toBe(0);
  expect(await checkPeriod(db, admin, { ...first, close: false })).toMatchObject({ outcome: 'ready' });
  const results = await Promise.all([checkPeriod(db, admin, first), checkPeriod(db, admin, first)]);
  expect(results.filter(Boolean)).toHaveLength(1);
  expect(await checkPeriod(db, admin, { ...second, from: '2024-02-02' })).toBeNull();
  await compare(db, { ...payments[0], rows: [] }, actor);
  expect(await checkPeriod(db, admin, second)).toMatchObject({ outcome: 'blocked', issues: 1 });
  await compare(db, payments[0], actor);
  expect(await checkPeriod(db, admin, second)).toMatchObject({ outcome: 'closed' });
  const records = await history(db, tenant);
  expect(records.through).toBe(second.to);
  expect(records.checks.filter((x) => x.outcome === 'closed').map((x) => x.totals)).toMatchObject([
    { topups: '0', returns: '2000' },
    { topups: '2000', returns: '0' },
  ]);
  expect(JSON.stringify(records)).not.toContain(payments[0].rows[0].receipt);
  expect(await balance(db, tenant, wallet)).toBe(0n);
});

it('跨期撤销保留原收入成本，禁止回填与篡改，运行角色可在当期冲退', async () => {
  const { tenant, buyer, wallet, admin } = await fixture(),
    sku = randomUUID(),
    order = randomUUID();
  const period = { from: '2024-04-01', to: '2024-05-01', close: true };
  expect(closing.safeParse({ ...period, to: '2999-05-01' }).success).toBe(false);
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'测试',100,20,0)`;
  await client`insert into purchases(tenant,buyer,request_id,id,sku,title,price,cost,state,created_at,finished_at)
 values(${tenant},${buyer},gen_random_uuid(),${order},${sku},'测试',100,20,'claimed','2024-04-15Z','2024-04-15Z')`;
  await client`insert into ledger_entries(tenant,event,debit,credit,cents,posted_at) values
 (${tenant},'seed','cash',${wallet},100,'2024-04-15Z'),
 (${tenant},${`reserve:${order}`},${wallet},'unearned',100,'2024-04-15Z'),
 (${tenant},${`sale:${order}`},'unearned','sales',100,'2024-04-15Z'),
 (${tenant},${`cost:${order}`},'cost_of_sales','inventory',20,'2024-04-15Z')`;
  expect(await checkPeriod(db, admin, period)).toMatchObject({ outcome: 'closed' });
  await expect(
    client`insert into ledger_entries values(${tenant},'late','cash','sales',1,'2024-04-30Z')`
  ).rejects.toThrow();
  await expect(client`delete from period_checks where tenant=${tenant}`).rejects.toThrow();
  await db.transaction(async (tx) => {
    await tx.execute(sql`set local role accthub_runtime`);
    await tx.execute(sql`select set_config('accthub.tenant',${tenant},true)`);
    expect(await reverse(tx, admin, order, '跨期冲退')).toBe(true);
    await post(tx, tenant, 'current', 'cash', 'test', 1n);
  });
  expect(await balance(db, tenant, wallet)).toBe(100n);
  expect((await reports(db, tenant, period)).total).toMatchObject({
    sales: '100',
    profit: '80',
    cost: '20',
    refunds: '0',
  });
  const date = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
  expect((await reports(db, tenant, { from: date(-1), to: date(1) })).total).toMatchObject({
    sales: '-100',
    cost: '0',
    profit: '-100',
    refunds: '100',
  });
});

it('复核迟到的已结日收款，重传日结单后才允许关闭下一期', async () => {
  const { tenant, buyer, wallet, admin } = await fixture();
  const first = { from: '2024-04-01', to: '2024-05-01', close: true };
  const second = { from: first.to, to: '2024-05-02', close: true };
  const empty = statement.parse({ tenant, channel: 'stripe', day: first.from, complete: true, rows: [] });
  await compare(db, empty, admin.buyer);
  expect((await checkPeriod(db, admin, first))?.outcome).toBe('closed');
  const id = randomUUID(),
    receipt = `pi_${randomUUID()}`,
    merchant = `acct_${id.replaceAll('-', '')}`;
  await db.transaction(async (tx) => {
    await tx.execute(sql`insert into topups(id,tenant,buyer,request_id,cents,live,state,merchant,payment_id,session_id,paid_at)
 values(${id},${tenant},${buyer},gen_random_uuid(),500,false,'paid',${merchant},${receipt},${id},'2024-04-01 12:00:00Z')`);
    await post(tx, tenant, `topup:${id}`, 'stripe_clearance', wallet, 500n);
  });
  expect(await checkPeriod(db, admin, second)).toMatchObject({ outcome: 'blocked', issues: 1 });
  expect((await history(db, tenant)).checks[0].evidence).toMatchObject({
    days: [{ status: 'stale', day: first.from }],
  });
  await compare(db, { ...empty, rows: [{ merchant, kind: 'payment', receipt, cents: '500' }] }, admin.buyer);
  expect((await checkPeriod(db, admin, second))?.outcome).toBe('closed');
  expect((await reports(db, tenant, first)).total.topups).toBe('0');
});

it('关账等候未提交的同租户日结单，读取锁释放后的差异；其他店铺可独立关账', async () => {
  const { tenant, admin } = await fixture(),
    other = await fixture();
  const period = { from: '2024-06-01', to: '2024-07-01', close: true };
  let pending: ReturnType<typeof checkPeriod> | undefined;
  await db.transaction(async (tx) => {
    const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
    await tx.execute(sql`insert into statement_checks(tenant,day,channel,digest,local_count,remote_count,issues,samples)
 values(${tenant},${period.from},'stripe','test',0,1,1,'[]')`);
    pending = checkPeriod(db, admin, period);
    await expect
      .poll(
        async () => {
          const [row] =
            await client`select exists(select from pg_locks where locktype='advisory' and not granted and ${pid}::int=any(pg_blocking_pids(pid))) as waiting`;
          return row.waiting;
        },
        { timeout: 5000 }
      )
      .toBe(true);
    expect((await checkPeriod(db, other.admin, period))?.outcome).toBe('closed');
  });
  expect(await pending).toMatchObject({ outcome: 'blocked', issues: 1 });
}, 15000);

it('余额投影正确但伪造收入或佣金快照错分，独立复算应阻止关账', async () => {
  const { tenant, admin, buyer, wallet } = await fixture();
  const sku = randomUUID(),
    [a, b] = [randomUUID(), randomUUID()].sort();
  await client`insert into accounts(tenant,buyer,email,password_hash,role)values
 (${tenant},${a},'a@example.org','-','agent'),(${tenant},${b},'b@example.org','-','agent')`;
  await client`insert into offers(tenant,sku,title,price,cost,available) values(${tenant},${sku},'一分毛利',101,100,0)`;
  await post(db, tenant, 'seed', 'cash', wallet, 202n);
  const rollback = new Error('回滚错误数据');
  await expect(
    db.transaction(async (tx) => {
      const make = async (wrong: boolean) => {
        const id = randomUUID();
        await tx.execute(sql`insert into purchases(tenant,buyer,request_id,id,sku,title,price,cost,state,finished_at)
 values(${tenant},${buyer},gen_random_uuid(),${id},${sku},'一分毛利',101,100,'claimed',now())`);
        await tx.execute(sql`insert into commission_plan(tenant,purchase,beneficiary,depth,bps,cents)values
 (${tenant},${id},${a},2,5000,${wrong ? 0 : 1}),(${tenant},${id},${b},1,5000,${wrong ? 1 : 0})`);
        await post(tx, tenant, `reserve:${id}`, wallet, 'unearned', 101n);
        await post(tx, tenant, `sale:${id}`, 'unearned', 'sales', 101n);
        await post(tx, tenant, `cost:${id}`, 'cost_of_sales', 'inventory', 100n);
        const recipient = wrong ? b : a;
        await post(tx, tenant, `commission:${id}:${recipient}`, 'commission', `wallet:${recipient}`, 1n);
        return id;
      };
      await make(false);
      expect((await inspect(tx, tenant)).count).toBe(0);
      const invalid = await make(true);
      await post(tx, tenant, 'misnamed', 'cash', 'sales', 1n);
      const issues = await inspect(tx, tenant);
      expect(issues.samples.wallets).toEqual([]);
      expect(issues.samples.events.sort()).toEqual([`commission_invalid:${invalid}`, 'misnamed']);
      expect(
        await checkPeriod(tx, admin, { from: '2024-01-01', to: '2024-01-02', close: true })
      ).toMatchObject({ outcome: 'blocked', issues: 2 });
      throw rollback;
    })
  ).rejects.toBe(rollback);
});
