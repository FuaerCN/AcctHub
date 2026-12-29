import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { type Actor, Conflict } from '../store/index.ts';
export const collectionInput = z.strictObject({
  standby: z.boolean().optional(),
  inherit: z.boolean().optional(),
  branch: z.uuid(),
  sku: z.uuid().nullable(),
  merchant: z.string().min(1).max(48).nullable(),
  revision: z.int().min(0).max(2147483646),
});
export type Registration = {
  provider?: 'epay' | 'alipay';
  tenant: string;
  platform?: string;
  merchant: string;
  active: boolean;
};
export async function collectionSettings(db: Db, platform: Db, a: Actor, registry: Registration[]) {
  if (a.role !== 'admin' || a.duty) throw new Conflict('FORBIDDEN');
  const rules = await db.execute(
    sql`select branch,sku,merchant,revision,inherit,standby from collection_rules where tenant=${a.tenant} order by branch,sku`
  );
  const shops = await db.execute<{ branch: string; slug: string }>(
    sql`select b.branch,d.slug from branches b join branch_directory d on d.tenant=b.branch where b.parent=${a.tenant} order by d.slug`
  );
  const items = await platform.execute(
    sql`select b.branch,o.sku,o.title from branches b join offers o on o.tenant=b.branch where b.parent=${a.tenant} and o.archived_at is null order by b.branch,o.title,o.sku`
  );
  return {
    rules,
    items,
    shops: shops.map((s) => ({
      ...s,
      merchant:
        registry.find((m) => m.tenant === s.branch && m.active && m.platform === a.tenant)?.merchant ?? null,
    })),
  };
}
export async function setCollector(
  db: Db,
  platform: Db,
  a: Actor,
  r: z.infer<typeof collectionInput>,
  registry: Registration[]
) {
  if (a.role !== 'admin' || a.duty) throw new Conflict('FORBIDDEN');
  if (r.standby && !r.merchant) throw new Conflict('INVALID');
  if (r.inherit && (!r.sku || r.merchant)) throw new Conflict('INVALID');
  if (
    r.merchant &&
    !registry.some(
      (m) => m.tenant === r.branch && m.platform === a.tenant && m.active && m.merchant === r.merchant
    )
  )
    throw new Conflict('INVALID');
  if (
    r.sku &&
    !(
      await platform.execute(
        sql`select 1 from branches b join offers o on o.tenant=b.branch where b.parent=${a.tenant} and b.branch=${r.branch} and o.sku=${r.sku} and o.archived_at is null`
      )
    ).length
  )
    throw new Conflict('INVALID');
  const providers = registry
    .filter((m) => m.tenant === r.branch && m.platform === a.tenant && m.active && m.merchant === r.merchant)
    .map((m) => m.provider ?? 'alipay');
  const channels = providers.length ? providers.join(',') : 'alipay';
  const [saved] =
    await db.execute(sql`insert into collection_rules(tenant,branch,sku,actor,merchant,revision,inherit,standby,providers)
 select parent,branch,${r.sku}::uuid,${a.buyer}::uuid,${r.merchant}::text,${r.revision + 1}::int,${r.inherit ?? false}::boolean,${r.standby ?? false}::boolean,string_to_array(${channels},',') from branches b
 where parent=${a.tenant} and branch=${r.branch} and (${r.revision}::int=0 or exists(select from collection_rules where tenant=${a.tenant} and branch=b.branch and sku is not distinct from ${r.sku} and revision=${r.revision}))
 on conflict(branch,sku) do update set providers=excluded.providers,standby=excluded.standby,inherit=excluded.inherit,merchant=excluded.merchant,actor=excluded.actor,revision=excluded.revision
 where collection_rules.revision=${r.revision} returning revision`);
  if (!saved) throw new Conflict('STALE');
  return { ok: true };
}
