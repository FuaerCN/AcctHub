import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import type { Actor } from './index.ts';

export const guestSettings = z.strictObject({
  enabled: z.boolean(),
  allowBranches: z.boolean(),
  version: z.int().min(0).max(2147483646),
});

const sellable = sql`o.published and o.archived_at is null and not o.restricted and o.price>=o.cost`;
const allowed = sql`not exists (select 1 from guest_branch_limits b where b.tenant=t.tenant)`;

export async function guestAllowed(db: Db, tenant: string, sku: string) {
  const [row] = await db.execute<{ enabled: boolean }>(sql`
 select ${allowed} and coalesce(p.enabled,g.enabled,true) as enabled
 from tenants t join offers o using(tenant)
 left join guest_settings g using(tenant) left join guest_products p using(tenant,sku)
 where t.tenant=${tenant} and o.sku=${sku} and ${sellable}`);
  return row?.enabled === true;
}

export async function guestPolicy(db: Db, target: { slug: string } | { tenant: string }) {
  const admin = 'tenant' in target;
  const [row] = await db.execute<{
    tenant: string;
    enabled: boolean;
    allowBranches: boolean;
    version: number;
    restricted: boolean;
    overrides: Record<string, boolean>;
  }>(sql`
 select t.tenant,coalesce(g.enabled,true) as enabled,coalesce(g.allow_branches,true) as "allowBranches",
 coalesce(g.version,0) as version,not (${allowed}) as restricted,
 coalesce((select jsonb_object_agg(p.sku,p.enabled) from guest_products p join offers o using(tenant,sku)
 where p.tenant=t.tenant and o.archived_at is null and (${admin} or (${sellable}))), '{}'::jsonb) as overrides
 from tenants t left join guest_settings g using(tenant)
 where ${admin ? sql`t.tenant=${target.tenant}` : sql`t.slug=${target.slug}`}`);
  return row;
}

export async function setGuestPolicy(db: Db, a: Actor, input: z.infer<typeof guestSettings>) {
  if (a.role !== 'admin' || a.duty) return false;
  const { enabled, allowBranches, version } = input;
  const rows =
    version === 0
      ? await db.execute(sql`insert into guest_settings(tenant,enabled,allow_branches,version,actor)
 values(${a.tenant},${enabled},${allowBranches},1,${a.buyer})
 on conflict (tenant) do nothing returning version`)
      : await db.execute(sql`update guest_settings set enabled=${enabled},allow_branches=${allowBranches},version=version+1,actor=${a.buyer},changed_at=clock_timestamp()
 where tenant=${a.tenant} and version=${version} returning version`);
  return rows.length === 1;
}
