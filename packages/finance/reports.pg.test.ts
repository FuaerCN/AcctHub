import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { period, reports } from './reports.ts';
import { runSentinel } from './sentinel.ts';

if (!process.env.ACCT_TEST_URL) throw new Error('请使用隔离测试库');
const client = postgres(process.env.ACCT_TEST_URL);
const db = drizzle(client);
afterAll(() => client.end());

it('采购退回、代扣服务费及平台手续费按借贷净额计入利润', async () => {
  const tenant = randomUUID();
  await db.execute(sql`insert into ledger_entries(tenant,event,debit,credit,cents,posted_at) values
 (${tenant},'buy','cost_of_sales','inventory',70,'2028-01-01 12:00Z'),
 (${tenant},'return','inventory','cost_of_sales',70,'2028-01-01 12:00Z'),
 (${tenant},'earned','cash','fee_income',10,'2028-01-01 12:00Z'),
 (${tenant},'reverse','fee_income','cash',3,'2028-01-01 12:00Z'),
 (${tenant},'fee','service_expense','cash',2,'2028-01-01 12:00Z')`);
  expect((await reports(db, tenant, { from: '2028-01-01', to: '2028-01-02' })).total).toMatchObject({
    cost: '2',
    feeIncome: '7',
    profit: '5',
  });
});

it('按 UTC 入账日统计，包含首日和空日，排除右端点，冲正不回写之前的日期', async () => {
  const tenant = randomUUID();
  const dates = period.parse({ from: '2028-02-28', to: '2028-03-02' });
  expect(period.safeParse({ ...dates, to: '2028-02-28' }).success).toBe(false);
  expect(period.safeParse({ ...dates, to: '2030-02-28' }).success).toBe(false);
  await db.execute(sql`INSERT INTO ledger_entries(tenant,event,debit,credit,cents,posted_at) VALUES
   (${tenant},'a','cash','sales',1000,'2028-02-28 08:00:00+08'),
   (${tenant},'b','commission','cash',100,'2028-02-28 23:59:59+00'),
   (${tenant},'c','warranty_cost','inventory',30,'2028-03-01 03:00:00+00'),
   (${tenant},'d','sales','wallet:demo',1000,'2028-03-01 04:00:00+00'),
   (${tenant},'e','cash','sales',200,'2028-03-02 00:00:00+00')`);
  const result = await reports(db, tenant, dates);
  expect(result.days.map((x) => [x.day, x.profit])).toEqual([
    ['2028-03-01', '-1030'],
    ['2028-02-29', '0'],
    ['2028-02-28', '900'],
  ]);
  expect(result.total).toMatchObject({
    profit: '-130',
    cost: '30',
    commission: '100',
    sales: '0',
    refunds: '1000',
  });
});

it('独立巡检记录异常并在恢复后保留历史，不改动资金事实', async () => {
  const tenant = randomUUID();
  await db.execute(sql`INSERT INTO tenants VALUES(${tenant},${tenant})`);
  await db.execute(sql`INSERT INTO ledger_balances VALUES (${tenant},'demo',1)`);
  const dates = period.parse({ from: '2028-03-01', to: '2028-03-02' });
  await runSentinel(db, tenant);
  const alert = await reports(db, tenant, dates);
  expect(alert.status).toMatchObject({ issues: 1, stale: false });
  expect(alert.alerts[0]).toMatchObject({ issues: 1, samples: { wallets: ['demo'] } });
  await db.execute(sql`DELETE FROM ledger_balances WHERE tenant=${tenant} AND account='demo'`);
  await runSentinel(db, tenant);
  const fixed = await reports(db, tenant, dates);
  expect(fixed.status).toMatchObject({ issues: 0 });
  expect(fixed.alerts).toHaveLength(1);
});

it('巡检水位并发更新导致快照冲突时，以新事务核对且只记录一次异常', async () => {
  const tenant = randomUUID();
  await client`insert into tenants(tenant,slug) values(${tenant},${tenant})`;
  await client`insert into ledger_balances values (${tenant},'conflict',1)`;
  let pending: ReturnType<typeof runSentinel> | undefined;
  try {
    await client.begin(async (tx) => {
      const [{ pid }] = await tx`select pg_backend_pid() as pid`;
      await tx`insert into finance_status values (${tenant},now(),0)`;
      pending = runSentinel(db, tenant);
      const deadline = Date.now() + 10000;
      while (Date.now() < deadline) {
        const [row] =
          await client`select exists(select from pg_stat_activity where ${pid}::int=any(pg_blocking_pids(pid))) as blocked`;
        if (row.blocked) return;
        await delay(20);
      }
      throw new Error('未观察到巡检等待水位更新');
    });
  } finally {
    await pending;
  }
  const [status] = await client`select issues from finance_status where tenant=${tenant}`;
  expect(status.issues).toBe(1);
  const alerts = await client`select issues from finance_alerts where tenant=${tenant}`;
  expect(alerts).toHaveLength(1);
});
