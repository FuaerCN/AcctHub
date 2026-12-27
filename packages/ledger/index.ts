import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

/** 调用方在同一事务中提交业务事实，凭证的任意失败都应中止整个事务。 */
export async function post(
  tx: PostgresJsDatabase,
  tenant: string,
  event: string,
  debit: string,
  credit: string,
  cents: bigint
): Promise<void> {
  if (typeof cents !== 'bigint' || cents <= 0n || BigInt.asIntN(64, cents) !== cents)
    throw new RangeError('凭证金额必须为可冲正的正整数分');
  if ([tenant, event, debit, credit].some((v) => !v.trim()) || debit === credit)
    throw new RangeError('凭证标识和科目不能为空，借贷科目须不同');
  await tx.execute(sql`
    INSERT INTO ledger_entries (tenant, event, debit, credit, cents)
    VALUES (${tenant}, ${event}, ${debit}, ${credit}, ${cents.toString()}::bigint)
  `);
}

/** 各科目余额统一以贷减借表示。 */
export async function balance(db: PostgresJsDatabase, tenant: string, account: string): Promise<bigint> {
  const [row] = await db.execute<{ cents: string }>(sql`
    SELECT cents::text FROM ledger_balances WHERE tenant = ${tenant} AND account = ${account}
  `);
  return BigInt(row?.cents ?? '0');
}

/** 单条查询在同一个快照下核对每个账户，零余额账户缺失也会报告。 */
export async function reconcile(db: PostgresJsDatabase, tenant: string) {
  return db.execute<{ account: string; expected: string | null; actual: string | null }>(sql`
    WITH expected AS (
      SELECT account, sum(delta) AS cents FROM ledger_lines
      WHERE tenant = ${tenant} GROUP BY account
    ), actual AS (
      SELECT account, cents FROM ledger_balances WHERE tenant = ${tenant}
    )
    SELECT account, expected.cents::text AS expected, actual.cents::text AS actual
    FROM expected FULL JOIN actual USING (account)
    WHERE expected.cents IS DISTINCT FROM actual.cents ORDER BY account
  `);
}
