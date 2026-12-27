import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import type { Actor } from '../store/index.ts';

export const budgetInput = z.strictObject({
  cents: z
    .string()
    .regex(/^(0|[1-9]\d{0,18})$/)
    .refine((value) => value.length < 19 || value <= '9223372036854775807'),
  version: z.int().min(0).max(2147483646),
});
export class BudgetExceeded extends Error {}
export async function lockBudget(tx: Db, tenant: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`upstream-budget:${tenant}`},0))`);
}
// 根据同一数据库快照计算。未决采购跨日保留，确认后计入入库日，拒绝不占用。
export async function budget(db: Db, tenant: string) {
  const [row] = await db.execute<{
    version: number;
    cents: string;
    spent: string;
    held: string;
    day: string;
  }>(sql`
 with boundary as (select (statement_timestamp() at time zone 'UTC')::date as day),
 setting as (select version,cents from upstream_budgets where tenant=${tenant} order by version desc limit 1)
 select to_char(day,'YYYY-MM-DD') as day,coalesce(version,0) as version,coalesce(cents,0)::text as cents,
 (select coalesce(sum(cents),0)::text from upstream_orders where tenant=${tenant} and state='imported'
  and imported_at>=day::timestamp at time zone 'UTC' and imported_at<(day+1)::timestamp at time zone 'UTC') as spent,
 (select coalesce(sum(cents),0)::text from upstream_orders where tenant=${tenant} and state in ('unknown','review')) as held
 from boundary left join setting on true`);
  const free = BigInt(row.cents) - BigInt(row.spent) - BigInt(row.held);
  return { ...row, remaining: String(free > 0n ? free : 0n) };
}
export async function setBudget(db: Db, { tenant, buyer, role }: Actor, input: z.infer<typeof budgetInput>) {
  if (role !== 'admin') return false;
  return db.transaction(async (tx) => {
    await lockBudget(tx, tenant);
    const previous = await budget(tx, tenant);
    if (input.version !== previous.version) return false;
    await tx.execute(
      sql`insert into upstream_budgets(tenant,actor,version,cents) values(${tenant},${buyer},${input.version + 1},${input.cents})`
    );
    return true;
  });
}
