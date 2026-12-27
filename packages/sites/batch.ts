import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

const selection = z.strictObject({
  sku: z.uuid().toLowerCase(),
  version: z.int().positive().max(2147483646),
});
export const batchCommand = z.strictObject({
  items: z
    .array(selection)
    .min(1)
    .max(100)
    .refine((rows) => new Set(rows.map((r) => r.sku)).size === rows.length),
  published: z.boolean(),
  apply: z.boolean(),
});
type Input = z.infer<typeof batchCommand>;
type Status = {
  sku: string;
  version: number;
  available: number;
  changed: boolean;
  restricted: boolean;
  groupOpen: boolean;
  invalidCards: boolean;
  belowCost: boolean;
  invalidRule: boolean;
};

// 只读取可用卡密数量，不回传明文、指纹或进货信息。
export async function inspect(
  db: Db,
  tenant: string,
  { items, published }: Pick<Input, 'items' | 'published'>
) {
  const ids = sql.join(
    items.map((item) => sql`${item.sku}::uuid`),
    sql`,`
  );
  const rows = await db.execute<Status>(sql`select o.sku,o.version,o.available,o.restricted,
 o.price<o.cost as "belowCost",o.published<>${published} as changed,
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
    blocked: published && changed.some((row) => row.invalidCards || row.invalidRule || row.belowCost),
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
    const operation = randomUUID();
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
