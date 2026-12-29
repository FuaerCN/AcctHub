import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { createTenant, credentials, verify } from '../identity/index.ts';

type Db = PostgresJsDatabase;
type Actor = { tenant: string; buyer: string; role?: string };
export const command = credentials
  .pick({ slug: true, password: true })
  .extend({ confirmed: z.literal(true) });
// 每层均须明确授权。上级减少层数后，历史店铺仍可管理。
const lineage = (tenant: string) => sql`with recursive lineage(id,level,allowed) as (
 select ${tenant}::uuid,0,true
 union all
 select b.parent,l.level+1,coalesce(c.extra_levels,0)>l.level
 from branches b join lineage l on b.branch=l.id
 left join branch_controls c on c.tenant=b.parent and c.buyer=b.agent
 where l.level<32
) select max(level) as depth,bool_and(allowed) and max(level)<32 as permitted from lineage`;
export async function list(db: Db, { tenant, buyer, role }: Actor) {
  if (role !== 'admin' && role !== 'agent') return null;
  const [status] = await db.execute<{ depth: number; limit: number }>(
    sql`select depth,case when permitted then coalesce((select shop_limit from branch_controls where tenant=${tenant} and buyer=${buyer}),1) else 0 end as limit from (${lineage(tenant)}) l`
  );
  const items = await db.execute<{
    agent: string;
    branch: string;
    slug: string;
    email: string;
    created: string;
    brand: string;
  }>(sql`
 select b.agent,b.branch,t.slug,t.brand,a.email,b.created_at as created from branches b
 join tenants t on t.tenant=b.branch
 join accounts a on (a.tenant,a.buyer)=(b.parent,b.agent)
 where b.parent=${tenant} and (${role === 'admin'} or b.agent=${buyer})
 order by b.created_at desc,t.slug`);
  return { depth: status.depth, shopLimit: status.limit, items };
}
export async function openBranch(db: Db, actor: Actor, input: z.infer<typeof command>) {
  const { tenant, buyer, role } = actor;
  if (role !== 'agent') return 'FORBIDDEN';
  try {
    return await db.transaction(async (tx) => {
      // 与冻结、改密和其他开店请求串行，锁后再核实身份，失败回滚子租户和管理员。
      const [account] = await tx.execute<{ email: string; password_hash: string }>(sql`
 select email,password_hash from accounts
 where tenant=${tenant} and buyer=${buyer} and role='agent' and not suspended and password_hash<>'guest'
 for update`);
      if (!account) return 'FORBIDDEN' as const;
      const [state] = await tx.execute<{ paused: boolean; permitted: boolean; owned: boolean }>(sql`
 select paused,permitted,
 (select count(*) from branches where parent=${tenant} and agent=${buyer}) >= coalesce((select shop_limit from branch_controls where tenant=${tenant} and buyer=${buyer}),1) as owned
 from tenants cross join (${lineage(tenant)}) l where tenant=${tenant} for share of tenants`);
      if (!state.permitted) return 'FORBIDDEN' as const;
      if (state.paused) return 'PAUSED' as const;
      if (state.owned) return 'CONFLICT' as const;
      if (await verify(input.password, account.password_hash)) return 'INVALID' as const;
      const branch = await createTenant(tx, input.slug, account.email, input.password);
      await tx.execute(sql`insert into branches(parent,agent,branch,administrator)
 values(${tenant},${buyer},${branch.tenant},${branch.buyer})`);
      return { slug: input.slug };
    });
  } catch (error) {
    if (
      error instanceof Error &&
      error.cause instanceof Error &&
      'code' in error.cause &&
      error.cause.code === '23505'
    )
      return 'CONFLICT';
    throw error;
  }
}

export async function available(db: Db, slug: string) {
  return !(await db.execute(sql`select 1 from tenants where slug=${slug}`)).length;
}
