import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { Conflict } from './conflict.ts';
import { pendingReview } from './fulfillment.ts';
import type { Actor } from './index.ts';

export async function coupons(db: Db, tenant: string) {
  return db.execute(
    sql`select code,cents::text,remaining,expires_at as expires from coupons where tenant=${tenant} order by expires_at desc`
  );
}
export async function createCoupon(
  db: Db,
  { tenant, buyer }: Actor,
  input: { code: string; cents: string; days: number; limit: number }
) {
  const rows =
    await db.execute(sql`insert into coupons(tenant,issued_by,code,cents,expires_at,quota,remaining) values
 (${tenant},${buyer},${input.code},${input.cents},now()+${input.days}*interval '1 day',${input.limit},${input.limit})
 on conflict do nothing returning code`);
  if (!rows.length) throw new Conflict('DUPLICATE');
}
export async function priceWithCoupon(
  db: Db,
  { tenant, buyer }: Actor,
  sku: string,
  code: string,
  consume = false
) {
  // 正式下单先锁商品，再锁券；预览不占名额。
  if (consume)
    await db.execute(sql`select 1 from coupons where tenant=${tenant} and code=${code} for update`);
  const unit = sql`retail_price(o.tenant,${buyer},o.price,o.cost,o.member_bps)`;
  const [row] = await db.execute<{
    price: string;
  }>(sql`select (${unit}-c.cents)::text as price from offers o join coupons c using(tenant)
 where o.published and not o.restricted and o.tenant=${tenant} and o.sku=${sku} and o.available>0 and c.code=${code} and c.remaining>0
 and c.expires_at>clock_timestamp() and ${unit}>c.cents and ${unit}-c.cents>=o.cost
 and not exists(select 1 from purchases where channel='store' and tenant=${tenant} and buyer=${buyer} and coupon=c.code and state<>'refunded')`);
  if (!row) throw new Conflict('UNAVAILABLE');
  if (consume)
    await db.execute(sql`update coupons set remaining=remaining-1 where tenant=${tenant} and code=${code}`);
  return row.price;
}
export async function history(db: Db, { tenant, buyer }: Actor, q: string, page: number) {
  const rows =
    await db.execute(sql`select id,sku,kind,title,price::text,promo_cents::text AS "promoCents",group_id,${pendingReview} AS "reviewPending",case when state='reserved' and exists(select 1 from group_sales g where g.tenant=purchases.tenant and g.id=purchases.group_id and g.state='open') then 'forming' when exists(select 1 from order_reversals r where r.tenant=purchases.tenant and r.order_id=purchases.id) then 'revoked' else state end as state from purchases where channel='store' and tenant=${tenant} and buyer=${buyer}
 and (strpos(lower(title),lower(${q}))>0 or strpos(id::text,lower(${q}))>0)
 order by created_at desc,id desc offset ${(page - 1) * 20} limit 21`);
  return { orders: rows.slice(0, 20), more: rows.length > 20 };
}
