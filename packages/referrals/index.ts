import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { FinanceConflict, relate } from '../finance/index.ts';
import { Conflict } from '../store/conflict.ts';

type Db = PostgresJsDatabase;
type Subject = { tenant: string; buyer: string };
const rate = (tenant: string) =>
  sql`coalesce((select bps from referral_rates where tenant=${tenant} order by id desc limit 1),0)`;

export async function referrals(db: Db, { tenant, buyer }: Subject) {
  const [row] = await db.execute<{ invite: string; bps: number; count: number }>(sql`
 select invite_code as invite,${rate(tenant)} as bps,
 (select count(*)::int from referrals where tenant=${tenant} and inviter=${buyer}) as count
 from accounts where tenant=${tenant} and buyer=${buyer}`);
  return row;
}
export async function configure(db: Db, { tenant, buyer }: Subject, bps: number) {
  await db.execute(sql`insert into referral_rates(tenant,owner_id,bps) values(${tenant},${buyer},${bps})`);
}

// 仅在注册新账户的事务中调用。共用管理端关系锁与分佣链校验。
export async function bindReferral(
  tx: Db,
  { tenant, buyer, email }: Subject & { email: string },
  invite: string
) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`relations:${tenant}`},0))`);
  const [owner] = await tx.execute<{ buyer: string; email: string; bps: number }>(sql`
 select buyer,email,case when role='agent' then ${rate(tenant)} else 0 end as bps from accounts
 where tenant=${tenant} and invite_code=${invite} and buyer<>${buyer}
 and not exists(select 1 from agent_relations where tenant=${tenant} and buyer=${buyer})
 for share`);
  if (!owner) throw new Conflict('UNAVAILABLE');
  const bound = await tx.execute(sql`insert into referrals(tenant,buyer,inviter,bps)
 values(${tenant},${buyer},${owner.buyer},${owner.bps}) on conflict do nothing returning buyer`);
  if (!bound.length) throw new Conflict('CONFLICT');
  if (owner.bps > 0) {
    try {
      if (!(await relate(tx, tenant, { email, parent: owner.email, bps: owner.bps })))
        throw new Conflict('UNAVAILABLE');
    } catch (error) {
      if (error instanceof FinanceConflict) throw new Conflict('UNAVAILABLE');
      throw error;
    }
  }
}
