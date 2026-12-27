import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { change, recordCatalog } from './catalog.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';

const uuid = z.uuid().toLowerCase();
const skuVersion = z.strictObject({ sku: uuid, version: z.int().positive().max(2147483646) });
const cents = z.string().regex(/^[1-9]\d{0,11}$/);
export const supplyCommand = z.discriminatedUnion('mode', [
  skuVersion.extend({ mode: z.literal('copy'), requestId: uuid, title: z.string().trim().min(1).max(160) }),
  skuVersion.extend({
    mode: z.literal('restock'),
    source: z.string().trim().min(1).max(80),
    expiresAt: z.iso.datetime().optional(),
    codes: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(2048)
          .refine((code) => !code.includes('\0'))
      )
      .min(1)
      .max(500),
  }),
  z.strictObject({
    mode: z.literal('isolate'),
    sku: uuid,
    id: uuid,
    reason: z.string().trim().min(1).max(240),
  }),
  z.strictObject({
    mode: z.literal('edit'),
    items: z
      .array(skuVersion)
      .min(1)
      .max(50)
      .refine((rows) => new Set(rows.map((r) => r.sku)).size === rows.length),
    price: cents.optional(),
    cost: z.union([cents, z.literal('0')]).optional(),
    reorderAt: z.int().min(0).max(1000000).optional(),
    instant: z.boolean().optional(),
    warrantyDays: z.int().min(0).max(3650).optional(),
  }),
]);
type Command = z.infer<typeof supplyCommand>;
type Product = {
  sku: string;
  kind: 'license' | 'card';
  title: string;
  price: string;
  cost: string;
  version: number;
  available: number;
  instant: boolean;
  warranty_days: number;
  reorder_at: number;
  published: boolean;
};
const fields = sql`sku,kind,title,price::text,cost::text,version,available,instant,warranty_days,reorder_at,published`;
async function product(tx: Db, tenant: string, sku: string, version?: number) {
  const [item] = await tx.execute<Product>(
    sql`select ${fields} from offers where tenant=${tenant} and sku=${sku} for update`
  );
  if (!item) throw new Conflict('NOT_FOUND');
  if (version !== undefined && version !== item.version) throw new Conflict('STALE');
  return item;
}

// 商品锁先于批次锁，与销售、补发的加锁顺序一致。已交付卡密仍可从原订单查询。
async function withdraw(
  db: Db,
  tenant: string,
  sku: string,
  id: string,
  manual?: { buyer: string; reason: string }
) {
  return db.transaction(async (tx) => {
    const item = await product(tx, tenant, sku);
    const [batch] = await tx.execute<{ actor: string | null; closed: boolean; expired: boolean }>(sql`
      select actor,closed_at is not null as closed,expires_at<=clock_timestamp() as expired
      from inventory_batches where tenant=${tenant} and sku=${sku} and id=${id} for update`);
    if (!batch) throw new Conflict('NOT_FOUND');
    if (batch.closed || (!manual && !batch.expired)) return;
    const buyer = manual?.buyer ?? batch.actor;
    if (!buyer) throw new Conflict('INVALID');
    const [stock] = await tx.execute<{ remaining: number; reserved: boolean }>(sql`
      select count(*) filter(where c.order_id is null)::integer as remaining,coalesce(bool_or(p.state='reserved'),false) as reserved
      from stock_cards c left join purchases p on p.tenant=c.tenant and p.id=c.order_id
      where c.tenant=${tenant} and c.sku=${sku} and c.batch_id=${id} and c.corrupted_at is null`);
    // 尚未付款的订单只占总量，不占卡号。不能收走最后一份预留或破坏退款回库。
    if (stock.reserved || stock.remaining > item.available) {
      if (manual) throw new Conflict('CONFLICT');
      return;
    }
    await tx.execute(sql`update inventory_batches set closed_at=clock_timestamp(),closed_by=${buyer},
      reason=${manual?.reason ?? '到期自动退出库存'},withdrawn=${stock.remaining}
      where tenant=${tenant} and sku=${sku} and id=${id}`);
    const [after] =
      await tx.execute<Product>(sql`update offers set available=available-${stock.remaining},version=version+1
      where tenant=${tenant} and sku=${sku} returning ${fields}`);
    await recordCatalog(tx, { tenant, buyer }, item, { ...after, batch: id });
  });
}
export async function expireBatches(db: Db) {
  const rows = await db.execute<{ tenant: string; sku: string; id: string }>(sql`
    select b.tenant,b.sku,b.id from inventory_batches b join offers o using(tenant,sku)
    where b.closed_at is null and b.expires_at<=statement_timestamp()
    and not exists(select 1 from stock_cards c join purchases p on p.tenant=c.tenant and p.id=c.order_id
      where c.tenant=b.tenant and c.sku=b.sku and c.batch_id=b.id and p.state='reserved')
    and o.available>=(select count(*) from stock_cards c where c.tenant=b.tenant and c.sku=b.sku and c.batch_id=b.id and c.order_id is null and c.corrupted_at is null)
    order by b.expires_at,b.id limit 50`);
  for (const row of rows) await withdraw(db, row.tenant, row.sku, row.id);
}
export async function manageSupply(db: Db, actor: Actor, input: Command) {
  const { tenant } = actor;
  if (input.mode === 'isolate')
    return withdraw(db, tenant, input.sku, input.id, { buyer: actor.buyer, reason: input.reason });
  if (input.mode === 'restock') {
    if (input.expiresAt && Date.parse(input.expiresAt) < Date.now() + 86400000) throw new Conflict('INVALID');
    await change(db, actor, input);
    return;
  }
  return db.transaction(async (tx) => {
    if (input.mode === 'copy') {
      const original = await product(tx, tenant, input.sku, input.version);
      // 从现有商品创建模板草稿。新 SKU 使用本次请求号，丢失回执后重复提交不会重复创建。
      const [copied] =
        await tx.execute<Product>(sql`insert into offers(tenant,sku,title,price,cost,available,published,kind,
        category,description,tags,instant,warranty_days,service_days,reorder_at)
        select tenant,${input.requestId},${input.title},price,cost,0,false,kind,category,description,tags,instant,warranty_days,service_days,reorder_at
        from offers where tenant=${tenant} and sku=${original.sku}
        on conflict(tenant,sku) do nothing returning ${fields}`);
      if (!copied) throw new Conflict('DUPLICATE');
      await recordCatalog(tx, actor, undefined, { ...copied, template: original.sku });
      return;
    }
    if (
      input.price === undefined &&
      input.cost === undefined &&
      input.reorderAt === undefined &&
      input.instant === undefined &&
      input.warrantyDays === undefined
    )
      throw new Conflict('INVALID');
    const ordered = [...input.items].sort((a, b) => (a.sku < b.sku ? -1 : 1));
    const rows = await tx.execute<Product>(
      sql`select ${fields} from offers where tenant=${tenant} and sku in (${sql.join(
        ordered.map((i) => sql`${i.sku}::uuid`),
        sql`,`
      )}) order by sku for update`
    );
    if (rows.length !== ordered.length || rows.some((r, i) => r.version !== ordered[i].version))
      throw new Conflict('STALE');
    for (const item of rows) {
      const price = input.price ?? item.price,
        cost = input.cost ?? item.cost;
      if (BigInt(price) < BigInt(cost)) throw new Conflict('BELOW_COST');
      if (
        item.cost !== cost &&
        (
          await tx.execute(
            sql`select from checkouts where tenant=${tenant} and sku=${item.sku} and state='pending' limit 1`
          )
        ).length
      )
        throw new Conflict('CONFLICT');
      const [after] =
        await tx.execute<Product>(sql`update offers set price=${price},cost=${cost},reorder_at=${input.reorderAt ?? item.reorder_at},
        instant=${input.instant ?? item.instant},warranty_days=${input.warrantyDays ?? item.warranty_days},version=version+1 where tenant=${tenant} and sku=${item.sku} returning ${fields}`);
      await recordCatalog(tx, actor, item, after);
    }
  });
}

export async function supplyReport(db: Db, tenant: string, page: number, batchPage: number) {
  return db.transaction(
    async (tx) => {
      const products = await tx.execute(sql`
      with sold as (select sku,count(*)::integer as volume from purchases p
        where tenant=${tenant} and state='claimed' and finished_at>=statement_timestamp()-interval '168 hours'
        and not exists(select from order_reversals r where r.tenant=p.tenant and r.order_id=p.id) group by sku)
      select o.sku,o.title,o.price::text,o.cost::text,o.version,o.available,o.kind,o.published,case when o.restricted then null else o.member_bps end as "memberBps",o.reorder_at as "reorderAt",
        o.instant,o.warranty_days as "warrantyDays",coalesce(s.volume,0) as volume,
        greatest(0,coalesce(s.volume,0)+o.reorder_at-o.available) as suggested
      from offers o left join sold s using(sku) where o.tenant=${tenant}
      order by (o.available<=o.reorder_at) desc,o.available,o.sku limit 51 offset ${page * 50}`);
      const batches = await tx.execute(sql`
      with recent as (select * from inventory_batches where tenant=${tenant}
        order by acquired_at desc,id,sku limit 31 offset ${batchPage * 30})
      select b.sku,b.id,o.title,b.source,b.acquired_at as "acquiredAt",b.expires_at as "expiresAt",b.closed_at as "closedAt",
        b.quantity,b.unit_cost::text as "unitCost",b.reason,b.withdrawn,b.upstream_request as "upstreamRequest",
        q.bad,q.reserved,q.delivered,q.remaining
      from recent b join offers o using(tenant,sku)
      cross join lateral (select count(*) filter(where c.corrupted_at is not null)::integer as bad,
        count(*) filter(where p.state='reserved')::integer as reserved,
        count(*) filter(where p.state='claimed')::integer as delivered,
        count(*) filter(where c.order_id is null and c.corrupted_at is null and b.closed_at is null)::integer as remaining
        from stock_cards c left join purchases p on p.tenant=c.tenant and p.id=c.order_id
        where c.tenant=b.tenant and c.sku=b.sku and c.batch_id=b.id) q
      order by b.acquired_at desc,b.id,b.sku`);
      const suppliers = await tx.execute(sql`
      with recent as (select * from upstream_orders where tenant=${tenant} and created_at>=statement_timestamp()-interval '720 hours'),
      quality as (select b.source,count(*) filter(where c.corrupted_at is not null)::int as bad from recent u
        join inventory_batches b on b.tenant=u.tenant and b.upstream_request=u.request_id
        join stock_cards c on c.tenant=b.tenant and c.sku=b.sku and c.batch_id=b.id group by b.source)
      select u.source,count(*)::int as attempts,count(*) filter(where u.state='imported')::int as imported,
        count(*) filter(where u.state in ('unknown','review'))::int as pending,coalesce(q.bad,0) as bad,
        round(avg(u.cents) filter(where u.state='imported'))::text as "avgCost",
        round((percentile_cont(0.95) within group(order by extract(epoch from u.imported_at-u.created_at)))::numeric,2)::text as "p95"
        from recent u left join quality q on q.source=u.source group by u.source,q.bad order by attempts desc,u.source limit 100`);
      return {
        products: products.slice(0, 50),
        batches: batches.slice(0, 30),
        suppliers,
        more: products.length > 50,
        moreBatches: batches.length > 30,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

// 按需读取订单号。批次列表不展开每一条卡密，也不带回用户身份或交付正文。
export async function batchOrders(db: Db, tenant: string, sku: string, id: string, page: number) {
  const rows = await db.execute<{ id: string; replaced: boolean }>(sql`
    select coalesce(order_id,original_order_id) as id,bool_or(corrupted_at is not null) as replaced
    from stock_cards where tenant=${tenant} and sku=${sku} and batch_id=${id}
    and coalesce(order_id,original_order_id) is not null
    group by coalesce(order_id,original_order_id) order by max(stock_cards.id) desc limit 31 offset ${page * 30}`);
  return { items: rows.slice(0, 30), more: rows.length > 30 };
}
