import { randomUUID } from 'node:crypto';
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
  await runSentinel(db);
  const alert = await reports(db, tenant, dates);
  expect(alert.status).toMatchObject({ issues: 1, stale: false });
  expect(alert.alerts[0]).toMatchObject({ issues: 1, samples: { wallets: ['demo'] } });
  await db.execute(sql`DELETE FROM ledger_balances WHERE tenant=${tenant} AND account='demo'`);
  await runSentinel(db);
  const fixed = await reports(db, tenant, dates);
  expect(fixed.status).toMatchObject({ issues: 0 });
  expect(fixed.alerts).toHaveLength(1);
});
