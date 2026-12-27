import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { afterAll, expect, it } from 'vitest';
import { balance, post, reconcile } from './index.ts';

const url = process.env.ACCT_TEST_URL;
if (!url) throw new Error('账本测试必须指定独立的 ACCT_TEST_URL');
const client = postgres(url, { max: 6 });
const db = drizzle(client);
afterAll(() => client.end());

it('金额超过安全整数依然精确，凭证不能改删、追加或跨租户串账', async () => {
  const tenant = randomUUID();
  const other = randomUUID();
  const wallet = `wallet:${randomUUID()}`;
  const amount = 9007199254740993n;
  await post(db, tenant, 'receipt', 'cash', wallet, amount);
  await post(db, other, 'receipt', 'cash', wallet, 2n);
  await expect(post(db, tenant, 'receipt', 'cash', wallet, 1n)).rejects.toThrow();
  await expect(post(db, tenant, 'invalid', wallet, wallet, 1n)).rejects.toThrow();
  await expect(post(db, tenant, 'negative', 'cash', wallet, -1n)).rejects.toThrow(RangeError);
  await expect(
    db.execute(sql`UPDATE ledger_entries SET cents = 2 WHERE tenant = ${tenant}`)
  ).rejects.toThrow();
  await expect(db.execute(sql`DELETE FROM ledger_entries WHERE tenant = ${tenant}`)).rejects.toThrow();
  expect(await balance(db, tenant, wallet)).toBe(amount);
  expect(await balance(db, tenant, 'cash')).toBe(-amount);
  expect(await balance(db, other, wallet)).toBe(2n);
  expect(await reconcile(db, tenant)).toHaveLength(0);
});

it('并发支出不能超出钱包，失败凭证和对应分录全部回滚', async () => {
  const tenant = randomUUID();
  const wallet = `wallet:${randomUUID()}`;
  await post(db, tenant, 'receipt', 'cash', wallet, 10n);
  const results = await Promise.allSettled(
    Array.from({ length: 20 }, (_, i) =>
      db.transaction((tx) => post(tx, tenant, `p${i}`, wallet, 'sales', 1n))
    )
  );
  expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(10);
  expect(await balance(db, tenant, wallet)).toBe(0n);
  expect(await balance(db, tenant, 'sales')).toBe(10n);
  expect(await reconcile(db, tenant)).toHaveLength(0);
});

it('两户相反一分差额均能检出，校验后回滚测试数据', async () => {
  const tenant = randomUUID();
  const first = `wallet:${randomUUID()}`;
  const second = `wallet:${randomUUID()}`;
  await post(db, tenant, 'one', 'cash', first, 2n);
  await post(db, tenant, 'two', 'cash', second, 2n);
  const rollback = new Error('结束对账演练');
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(sql`
      UPDATE ledger_balances SET cents = cents + CASE WHEN account = ${first} THEN 1 ELSE -1 END
      WHERE tenant = ${tenant} AND account IN (${first}, ${second})
    `);
      const issues = await reconcile(tx, tenant);
      expect(issues).toHaveLength(2);
      expect(issues).toContainEqual({ account: first, expected: '2', actual: '3' });
      expect(issues).toContainEqual({ account: second, expected: '2', actual: '1' });
      throw rollback;
    })
  ).rejects.toBe(rollback);
  expect(await reconcile(db, tenant)).toHaveLength(0);
});

it('边界金额无舍入，超出单笔范围提前拒绝，余额溢出时整张凭证回滚', async () => {
  const tenant = randomUUID(),
    wallet = `wallet:${randomUUID()}`;
  const max = 9223372036854775807n;
  await post(db, tenant, 'max', 'cash', wallet, max);
  await expect(post(db, tenant, 'too-much', 'cash', wallet, max + 1n)).rejects.toThrow(RangeError);
  await expect(post(db, tenant, 'blank', '\t', wallet, 1n)).rejects.toThrow(RangeError);
  await expect(post(db, tenant, 'overflow', 'a-before-wallet', wallet, 1n)).rejects.toThrow();
  expect(await balance(db, tenant, wallet)).toBe(max);
  expect(await db.execute(sql`select event from ledger_entries where tenant=${tenant}`)).toEqual([
    { event: 'max' },
  ]);
  expect(await reconcile(db, tenant)).toHaveLength(0);
  await post(db, tenant, 'reverse', wallet, 'cash', max);
  expect(await balance(db, tenant, wallet)).toBe(0n);
  const rollback = new Error('回滚演练');
  await expect(
    db.transaction(async (tx) => {
      await tx.execute(sql`delete from ledger_balances where tenant=${tenant} and account=${wallet}`);
      expect(await reconcile(tx, tenant)).toEqual([{ account: wallet, expected: '0', actual: null }]);
      throw rollback;
    })
  ).rejects.toBe(rollback);
});
