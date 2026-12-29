import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { type Actor, Conflict } from '../store/index.ts';

const plan = z.string().trim().min(1).max(64).nullable();
export const planInput = z.strictObject({ branch: z.uuid(), plan });
export const feeInput = z
  .strictObject({
    branch: z.uuid().nullable(),
    sku: z.uuid().nullable(),
    plan,
    productLimit: z.int().min(0).max(1000000).nullable().optional(),
    staffLimit: z.int().min(0).max(1000000).nullable().optional(),
    allowUpstream: z.boolean().optional(),
    fixed: z.string().regex(/^(0|[1-9]\d{0,11})$/),
    bps: z.int().min(0).max(10000),
    cap: z
      .string()
      .regex(/^[1-9]\d{0,11}$/)
      .nullable(),
    enabled: z.boolean(),
    revision: z.int().min(0).max(2147483646),
  })
  .refine((r) => (!r.sku || r.branch) && (!r.branch || !r.plan));
export async function feeSettings(db: Db, platform: Db, tenant: string) {
  const rules = await db.execute(
    sql`select branch,sku,plan,product_limit as "productLimit",staff_limit as "staffLimit",allow_upstream as "allowUpstream",fixed::text,bps,cap::text,revision,enabled from shop_fee_rules where tenant=${tenant} order by branch,sku,plan`
  );
  const shops = await db.execute(
    sql`select b.branch,t.slug,p.plan from branches b join branch_directory t on b.branch=t.tenant left join shop_plans p on p.tenant=b.parent and p.branch=b.branch where b.parent=${tenant} order by t.slug`
  );
  const items = await platform.execute(
    sql`select b.branch,o.sku,o.title from branches b join offers o on o.tenant=b.branch where b.parent=${tenant} order by b.branch,o.title,o.sku`
  );
  return { rules, shops, items };
}
export async function saveFee(db: Db, platform: Db, a: Actor, r: z.infer<typeof feeInput>) {
  if (!r.plan && (r.productLimit != null || r.staffLimit != null || r.allowUpstream === false))
    throw new Conflict('INVALID');
  if (
    r.sku &&
    !(
      await platform.execute(
        sql`select 1 from branches b join offers o on o.tenant=b.branch where b.parent=${a.tenant} and b.branch=${r.branch} and o.sku=${r.sku}`
      )
    ).length
  )
    throw new Conflict('INVALID');
  return db.transaction(async (tx) => {
    const { tenant, buyer } = a;
    const [saved] =
      await tx.execute(sql`insert into shop_fee_rules(tenant,actor,branch,sku,plan,fixed,bps,cap,revision,enabled,product_limit,staff_limit,allow_upstream)
 select ${tenant}::uuid,${buyer}::uuid,${r.branch}::uuid,${r.sku}::uuid,${r.plan}::text,${r.fixed}::bigint,${r.bps}::int,${r.cap}::bigint,${r.revision + 1}::int,${r.enabled}::boolean,${r.productLimit ?? null}::int,${r.staffLimit ?? null}::int,${r.allowUpstream ?? true}::boolean
 where (${r.branch}::uuid is null or exists(select from branches where parent=${tenant} and branch=${r.branch}))
 and (${r.revision}::int=0 or exists(select from shop_fee_rules where tenant=${tenant} and branch is not distinct from ${r.branch} and sku is not distinct from ${r.sku} and plan is not distinct from ${r.plan} and revision=${r.revision}))
 on conflict(tenant,branch,sku,plan) do update set actor=excluded.actor,fixed=excluded.fixed,bps=excluded.bps,cap=excluded.cap,revision=excluded.revision,enabled=excluded.enabled,product_limit=excluded.product_limit,staff_limit=excluded.staff_limit,allow_upstream=excluded.allow_upstream
 where shop_fee_rules.revision=${r.revision} returning revision`);
    if (!saved) throw new Conflict('STALE');
    return { ok: true };
  });
}
export async function assignPlan(db: Db, a: Actor, r: z.infer<typeof planInput>) {
  const [row] = await db.execute(sql`insert into shop_plans(tenant,branch,plan,actor)
 select parent,branch,${r.plan}::text,${a.buyer}::uuid from branches where parent=${a.tenant} and branch=${r.branch}
 on conflict(branch) do update set actor=excluded.actor,plan=excluded.plan returning branch`);
  if (!row) throw new Conflict('INVALID');
  return { ok: true };
}
