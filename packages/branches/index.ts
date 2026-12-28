import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { createTenant, credentials, verify } from '../identity/index.ts';

type Db = PostgresJsDatabase;
type Actor = { tenant: string; buyer: string; role?: string };
export const command = credentials
  .pick({ slug: true, password: true })
  .extend({ confirmed: z.literal(true) });
const depth = (tenant: string) => sql`(with recursive lineage(id,level) as (
 select ${tenant}::uuid,0
 union all
 select parent,level+1 from branches b join lineage l on l.id=b.branch where level<32
) select max(level) from lineage)`;
export async function list(db: Db, { tenant, buyer, role }: Actor) {
  if (role !== 'admin' && role !== 'agent') return null;
  const [status] = await db.execute<{ depth: number; limit: number }>(
    sql`select ${depth(tenant)} as depth, coalesce((select shop_limit from branch_controls where tenant=${tenant} and buyer=${buyer}),1) as limit`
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
      const [state] = await tx.execute<{ paused: boolean; depth: number; owned: boolean }>(sql`
 select paused,${depth(tenant)} as depth,
 (select count(*) from branches where parent=${tenant} and agent=${buyer}) >= coalesce((select shop_limit from branch_controls where tenant=${tenant} and buyer=${buyer}),1) as owned
 from tenants where tenant=${tenant} for share`);
      if (state.depth >= 32) return 'FORBIDDEN' as const;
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
