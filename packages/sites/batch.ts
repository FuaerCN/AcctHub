import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

const selection = z.strictObject({
  sku: z.uuid().toLowerCase(),
  version: z.int().positive().max(2147483646),
});
export const batchCommand = z
  .strictObject({
    items: z
      .array(selection)
      .min(1)
      .max(100)
      .refine((rows) => new Set(rows.map((r) => r.sku)).size === rows.length),
    published: z.boolean().optional(),
    price: z
      .string()
      .regex(/^[1-9]\d{0,7}$/)
      .optional(),
    apply: z.boolean(),
    schedule: z.strictObject({ id: z.uuid(), at: z.iso.datetime() }).optional(),
  })
  .refine((v) =>
    v.price !== undefined ? v.published === undefined && !v.schedule : v.published !== undefined
  );
type Input = z.infer<typeof batchCommand>;
type Status = {
  sku: string;
  version: number;
  available: number;
  changed: boolean;
  restricted: boolean;
  groupOpen: boolean;
  invalidCards: boolean;
  price: string;
  belowCost: boolean;
  invalidRule: boolean;
};

// 只读取可用卡密数量，不回传明文、指纹或进货信息。
export async function inspect(
  db: Db,
  tenant: string,
  { items, published, price }: Pick<Input, 'items' | 'published' | 'price'>
) {
  const ids = sql.join(
    items.map((item) => sql`${item.sku}::uuid`),
    sql`,`
  );
  const rows = await db.execute<Status>(sql`select o.sku,o.version,o.available,o.restricted,
 o.price::text as price,coalesce(${price ?? null}::bigint,o.price)<o.cost as "belowCost",case when ${price ?? null}::bigint is null then o.published<>${published ?? null} else o.price<>${price ?? null}::bigint end as changed,
 exists(select from group_sales where tenant=o.tenant and sku=o.sku and state='open') as "groupOpen",
 (o.kind='card' and o.available+(select count(*) from checkouts h where h.tenant=o.tenant and h.sku=o.sku and h.state='pending')
 <>(select count(*) from sellable_cards c where c.tenant=o.tenant and c.sku=o.sku)) as "invalidCards",
 o.restricted<>exists(select from pricing_rules where tenant=o.tenant and sku=o.sku and retired_at is null) as "invalidRule"
 from offers o where o.tenant=${tenant} and o.sku in (${ids}) order by o.sku`);
  const expected = new Map(items.map((item) => [item.sku, item.version]));
  if (rows.length !== items.length || rows.some((row) => row.version !== expected.get(row.sku))) return null;
  const changed = rows.filter((row) => row.changed);
  return {
    items: rows,
    changed: changed.length,
    blocked: price
      ? changed.some((r) => r.belowCost || r.restricted || r.groupOpen)
      : !!published && changed.some((row) => row.invalidCards || row.invalidRule || row.belowCost),
  };
}
export async function batch(db: Db, actor: { tenant: string; buyer: string }, input: Input) {
  const { tenant, buyer } = actor;
  if (!input.apply) return inspect(db, tenant, input);
  return db.transaction(async (tx) => {
    // 多行始终按 SKU 排序加锁。等待结束后重新取库存快照并校验整批版本。
    const ids = sql.join(
      input.items.map((item) => sql`${item.sku}::uuid`),
      sql`,`
    );
    await tx.execute(
      sql`select sku from offers where tenant=${tenant} and sku in (${ids}) order by sku for update`
    );
    const status = await inspect(tx, tenant, input);
    if (!status || status.blocked || !status.changed) return status;
    if (input.schedule) {
      const { id, at } = input.schedule;
      const command = JSON.stringify({ items: input.items, published: input.published, apply: true });
      const [saved] = await tx.execute(
        sql`insert into listing_schedules(tenant,actor,id,run_at,command) select ${tenant},${buyer},${id},${at},${command}::jsonb where ${at}::timestamptz>clock_timestamp() on conflict do nothing returning id`
      );
      if (!saved) {
        const [prior] = await tx.execute(
          sql`select 1 from listing_schedules where tenant=${tenant} and actor=${buyer} and id=${id} and run_at=${at} and command=${command}::jsonb and state='pending'`
        );
        if (!prior) return null;
      }
      return status;
    }
    const operation = randomUUID();
    if (input.price) {
      await tx.execute(sql`with original as materialized (select sku,price,version from offers where tenant=${tenant} and sku in (${ids}) and price<>${input.price}), updated as (
    update offers o set price=${input.price},version=o.version+1 from original r where o.tenant=${tenant} and o.sku=r.sku returning o.sku,o.price,o.version,r.price as prior)
    insert into site_changes(tenant,actor,sku,before_change,after_change)
    select ${tenant},${buyer},sku,jsonb_build_object('price',prior::text,'version',version-1),jsonb_build_object('price',price::text,'version',version,'batch',${operation}::uuid) from updated`);
      return status;
    }
    await tx.execute(sql`with updated as (
 update offers set published=${input.published},version=version+1
 where tenant=${tenant} and sku in (${ids}) and published<>${input.published}
 returning sku,published,version,available)
 insert into site_changes(tenant,actor,sku,before_change,after_change)
 select ${tenant},${buyer},sku,
 jsonb_build_object('published',not published,'version',version-1,'available',available),
 jsonb_build_object('published',published,'version',version,'available',available,'batch',${operation}::uuid) from updated`);
    return status;
  });
}

export async function runListings(db: Db, scope?: string) {
  return db.transaction(async (tx) => {
    const due = await tx.execute<{ tenant: string; actor: string; id: string; command: unknown }>(
      sql`select tenant,actor,id,command from listing_schedules where state='pending' and run_at<=statement_timestamp() and (${scope ?? null}::uuid is null or tenant=${scope ?? null}) order by run_at,id limit 1 for update skip locked`
    );
    for (const row of due) {
      const [owner] = await tx.execute(
        sql`select 1 from accounts where tenant=${row.tenant} and buyer=${row.actor} and role='admin' and not suspended for share`
      );
      const input = batchCommand.safeParse(row.command);
      const result =
        owner &&
        input.success &&
        !input.data.schedule &&
        input.data.published !== undefined &&
        input.data.apply
          ? await batch(tx, { tenant: row.tenant, buyer: row.actor }, input.data).catch((error: unknown) => {
              const cause = error instanceof Error ? error.cause : error;
              if (
                cause instanceof Error &&
                'constraint_name' in cause &&
                cause.constraint_name === 'plan_limit'
              )
                return null;
              throw error;
            })
          : null;
      await tx.execute(
        sql`update listing_schedules set state=${result && !result.blocked ? 'applied' : 'stale'} where tenant=${row.tenant} and id=${row.id}`
      );
    }
  });
}
export async function cancelListing(db: Db, tenant: string, id: string) {
  const rows = await db.execute(
    sql`update listing_schedules set state='cancelled' where tenant=${tenant} and id=${id} and state='pending' returning id`
  );
  return rows.length === 1;
}
