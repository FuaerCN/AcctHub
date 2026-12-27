import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { inspect } from './reconcile.ts';
import { dailyReport, period } from './reports.ts';
import { localRows, sources, statementDigest } from './statements.ts';

export const closing = period
  .safeExtend({ close: z.boolean() })
  .strict()
  .refine(({ from, to }) => from >= '2000-01-01' && to <= new Date().toISOString().slice(0, 10));

export async function history(db: Db, tenant: string) {
  return db.transaction(
    async (tx) => {
      const [last] = await tx.execute(
        sql`select max(ends)::text as through,(select min(posted_at at time zone 'UTC')::date::text from ledger_entries where tenant=${tenant}) as first from period_checks where tenant=${tenant} and outcome='closed'`
      );
      const checks = await tx.execute(
        sql`select id,actor,checked_at as at,starts::text as "from",ends::text as "to",issues,outcome,totals,evidence from period_checks where tenant=${tenant} order by checked_at desc limit 20`
      );
      return { through: last.through, first: last.first, checks };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

type Check = {
  day: string;
  channel: keyof typeof sources;
  id: string | null;
  issues: number | null;
  digest: string | null;
};
async function verifyDays(tx: Db, tenant: string, from: string, to: string) {
  // 旧期间可能迟到业务回执。先聚合每日笔数，旧日增减也必须复核，不能仅凭旧的零差异摘要跳过。
  const days = sql.join(
    Object.entries(sources).map(
      ([name, source]) => sql`
 select ${name}::text as channel,(at at time zone 'UTC')::date as day,count(*) as n from (${source}) t
 where tenant=${tenant} and at<${to}::date::timestamp at time zone 'UTC' group by 2`
    ),
    sql` union all `
  );
  const refs = await tx.execute<Check>(sql`with latest as (
 select distinct on(channel,day) day,channel,id,issues,digest,local_count from statement_checks
 where tenant=${tenant} and day<${to}::date order by channel,day,checked_at desc,id desc)
 select day::text,channel,id,issues,digest from (${days}) active full join latest using(channel,day)
 where day>=${from}::date or issues>0 or coalesce(local_count,0)<>coalesce(n,0) order by day,channel`);
  const evidence = [];
  for (const { day, channel, id, issues, digest } of refs) {
    let status = 'ok';
    if (!id) status = 'missing';
    else if (issues) status = 'mismatch';
    else {
      const rows = await localRows(tx, tenant, day, channel);
      if (rows.length > 10000 || statementDigest(rows, rows) !== digest) status = 'stale';
    }
    evidence.push({ day, channel, id, status });
  }
  return evidence;
}

export async function checkPeriod(
  db: Db,
  actor: { tenant: string; buyer: string },
  input: z.infer<typeof closing>
) {
  const { from, to, close } = closing.parse(input);
  const { tenant, buyer } = actor;
  return db.transaction(
    async (tx) => {
      // 必须先等待记账事务结束，再读取新快照。检查期间锁住本租户的凭证和日结单写入。
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('close:'||${tenant}::text,0))`);
      const [range] = await tx.execute(sql`select
   (select max(ends)::text from period_checks where tenant=${tenant} and outcome='closed') as through,
   exists(select from ledger_entries where tenant=${tenant} and posted_at<${from}::date::timestamp at time zone 'UTC') as earlier`);
      if (range.through ? range.through !== from : range.earlier) return null;
      const { count } = await inspect(tx, tenant);
      const days = await verifyDays(tx, tenant, from, to);
      const issues = count + days.filter((d) => d.status !== 'ok').length;
      const [totals] = await dailyReport(tx, tenant, { from, to });
      const outcome = issues ? 'blocked' : close ? 'closed' : 'ready';
      const [item] =
        await tx.execute(sql`insert into period_checks(tenant,actor,starts,ends,outcome,issues,evidence,totals)
 values(${tenant},${buyer},${from},${to},${outcome},${issues},${JSON.stringify({ count, days })}::jsonb,${JSON.stringify(totals)}::jsonb)
 returning id,outcome,issues`);
      return item;
    },
    { isolationLevel: 'read committed' }
  );
}
