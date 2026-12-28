import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { type Actor, Conflict } from '../store/index.ts';
import { lockBudget } from './budget.ts';

export const permission = z.strictObject({
  branch: z.uuid(),
  enabled: z.boolean(),
  revision: z.int().min(0).max(2147483646),
});

export async function authorized(db: Db, tenant: string) {
  const [blocked] = await db.execute(sql`select 1 from upstream_blocked where tenant=${tenant}`);
  return !blocked;
}

export async function permissions(db: Db, a: Actor) {
  if (a.role !== 'admin' || a.duty) throw new Conflict('FORBIDDEN');
  return db.execute(sql`select b.branch,t.slug,coalesce(p.enabled,false) as enabled,coalesce(p.revision,0) as revision
 from branches b join branch_directory t on t.tenant=b.branch left join upstream_permissions p on p.tenant=b.parent and p.branch=b.branch
 where b.parent=${a.tenant} order by t.slug`);
}

export function permit(db: Db, a: Actor, r: z.infer<typeof permission>) {
  return db.transaction(async (tx) => {
    if (a.role !== 'admin' || a.duty || !(await authorized(tx, a.tenant))) throw new Conflict('FORBIDDEN');
    // 授权变化与该分店的新采购意图串行，锁内无外部请求。
    await lockBudget(tx, r.branch);
    const [saved] =
      await tx.execute(sql`insert into upstream_permissions(tenant,branch,actor,enabled,revision)
 select parent,branch,${a.buyer}::uuid,${r.enabled}::boolean,${r.revision + 1}::int from branches where parent=${a.tenant}
 and branch=${r.branch} and (${r.revision}::int=0 or exists(select from upstream_permissions where branch=${r.branch} and revision=${r.revision}))
 on conflict(branch) do update set actor=excluded.actor,enabled=excluded.enabled,revision=excluded.revision,changed_at=clock_timestamp()
 where upstream_permissions.tenant=excluded.tenant and upstream_permissions.revision=${r.revision} returning revision`);
    if (!saved) throw new Conflict('STALE');
    return { ok: true };
  });
}
