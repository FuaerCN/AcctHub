import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { post } from '../ledger/index.ts';
import { FinanceConflict } from './reversals.ts';
export const operation = z
  .strictObject({
    email: z.email(),
    buyer: z.uuid().optional(),
    version: z.int().nonnegative(),
    requestId: z.uuid(),
    action: z.enum(['freeze', 'resume', 'revoke', 'credit', 'debit']),
    cents: z.string().regex(/^(0|[1-9]\d{0,7})$/),
    reason: z.string().trim().min(1).max(240),
  })
  .refine((r) => ['credit', 'debit'].includes(r.action) === (r.cents !== '0'));

export async function operate(
  db: Db,
  { tenant, buyer: actor }: { tenant: string; buyer: string },
  cmd: z.infer<typeof operation>
) {
  const { email, requestId, version, action, cents, reason } = cmd;
  return db.transaction(async (tx) => {
    const [member] = await tx.execute<{ buyer: string; suspended: boolean; action_version: number }>(sql`
 select buyer,suspended,action_version from accounts where tenant=${tenant} and email=${email}
 and role<>'admin' and buyer<>${actor} for update`);
    if (!member) return false;
    const { buyer } = member;
    // 删除空号后邮箱可再次注册。旧确认框不得对同邮箱的新账号操作。
    if (cmd.buyer && cmd.buyer !== buyer) throw new FinanceConflict();
    const [prior] = await tx.execute<{ same: boolean }>(sql`
 select (buyer=${buyer} and actor=${actor} and action=${action} and cents=${cents} and reason=${reason} and version=${version}) as same
 from member_actions where tenant=${tenant} and request_id=${requestId}`);
    if (prior?.same) return true;
    if (
      prior ||
      member.action_version !== version ||
      (action === 'freeze' && member.suspended) ||
      (action === 'resume' && !member.suspended)
    )
      throw new FinanceConflict();
    const inserted =
      await tx.execute(sql`insert into member_actions(tenant,buyer,actor,request_id,action,reason,version,cents)
 values(${tenant},${buyer},${actor},${requestId},${action},${reason},${version},${cents})
 on conflict do nothing returning buyer`);
    if (!inserted.length) throw new FinanceConflict();
    const suspended = action === 'freeze' || (action !== 'resume' && member.suspended);
    await tx.execute(
      sql`update accounts set suspended=${suspended},action_version=action_version+1 where tenant=${tenant} and buyer=${buyer}`
    );
    if (action === 'revoke' || action === 'freeze') {
      await tx.execute(sql`delete from sessions where tenant=${tenant} and buyer=${buyer}`);
      await tx.execute(
        sql`update reseller_keys set revoked_at=clock_timestamp() where tenant=${tenant} and buyer=${buyer} and revoked_at is null`
      );
    }
    if (action === 'credit' || action === 'debit') {
      const wallet = `wallet:${buyer}`;
      await post(
        tx,
        tenant,
        `adjust:${requestId}`,
        action === 'credit' ? 'wallet_adjustments' : wallet,
        action === 'credit' ? wallet : 'wallet_adjustments',
        BigInt(cents)
      );
    }
    return true;
  });
}
export async function memberHistory(db: Db, tenant: string, email: string) {
  const rows =
    await db.execute(sql`select m.action,m.reason,m.cents::text,m.created_at as at,a.email as actor,m.request_id as id
 from member_actions m join accounts b using(tenant,buyer) join accounts a on a.tenant=m.tenant and a.buyer=m.actor
 where m.tenant=${tenant} and b.email=${email} order by m.version desc limit 50`);
  return { rows };
}

export function setRate(
  db: Db,
  { tenant, buyer: actor }: { tenant: string; buyer: string },
  { email, bps, version }: { email: string; bps: number; version: number }
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{
      buyer: string;
    }>(sql`update accounts set action_version=action_version+1 where tenant=${tenant} and role='agent'
   and email=${email} and not suspended and action_version=${version} and buyer<>${actor} returning buyer`);
    if (!row) throw new FinanceConflict();
    await tx.execute(sql`insert into reseller_rates(tenant,buyer,version,actor,bps)
    values(${tenant},${row.buyer},${version},${actor},${bps})`);
  });
}

export async function removeMember(
  db: Db,
  actor: { tenant: string; buyer: string },
  buyer: string,
  version: number
) {
  if (actor.buyer === buyer) throw new FinanceConflict();
  try {
    await db.execute(sql`insert into member_removals(tenant,buyer,actor,version)
    values(${actor.tenant},${buyer},${actor.buyer},${version})`);
  } catch (error) {
    const cause = error instanceof Error ? error.cause : null;
    if (cause instanceof Error && 'code' in cause && ['23503', '23505', '23514'].includes(String(cause.code)))
      throw new FinanceConflict();
    throw error;
  }
}
