import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { calculateSale, type PriceKind } from '../money/pricing.ts';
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
type Item = { price: string; retail: string; cost: string };
type Choice = { kind: Exclude<PriceKind, 'member' | 'retail'>; price: string; extra?: string };

export async function resolveSale(
  db: Db,
  { tenant, buyer }: Actor,
  item: Item,
  input: { coupon?: string; promoCents?: string },
  mode: 'preview' | 'purchase' | { heldDiscount: string },
  choice?: Choice
) {
  if (choice && input.coupon) throw new Conflict('INVALID');
  const consume = mode === 'purchase';
  let discount = typeof mode === 'object' ? BigInt(mode.heldDiscount) : 0n;
  if (input.coupon && typeof mode === 'string') {
    const code = input.coupon;
    // 正式下单先锁商品，再锁券，再检查是否已使用。沿用预留时的券无需二次扣减。
    if (consume)
      await db.execute(sql`select 1 from coupons where tenant=${tenant} and code=${code} for update`);
    const [coupon] = await db.execute<{ cents: string }>(sql`select c.cents::text from coupons c
 where c.tenant=${tenant} and c.code=${code} and c.remaining>0 and c.expires_at>clock_timestamp()
 and not exists(select 1 from checkouts where tenant=${tenant} and buyer=${buyer} and coupon=c.code and state='pending')
 and not exists(select 1 from purchases where channel='store' and tenant=${tenant} and buyer=${buyer} and coupon=c.code and state<>'refunded')`);
    if (!coupon) throw new Conflict('UNAVAILABLE');
    discount = BigInt(coupon.cents);
  }
  const result = calculateSale({
    kind: choice?.kind ?? (item.price === item.retail ? 'retail' : 'member'),
    unit: BigInt(choice?.price ?? item.price),
    retail: BigInt(item.retail),
    cost: BigInt(item.cost),
    premium: BigInt(choice?.extra ?? 0),
    credit: BigInt(input.promoCents ?? 0),
    discount,
  });
  if (result.error) throw new Conflict(result.error);
  if (consume && input.coupon)
    await db.execute(
      sql`update coupons set remaining=remaining-1 where tenant=${tenant} and code=${input.coupon}`
    );
  return result;
}
export async function previewSale(db: Db, actor: Actor, sku: string, coupon?: string) {
  const [item] =
    await db.execute<Item>(sql`select price::text as retail,retail_price(tenant,${actor.buyer},price,cost,member_bps)::text AS price,cost::text FROM offers
 WHERE tenant=${actor.tenant} AND sku=${sku} AND published AND NOT restricted AND available>0`);
  if (!item) throw new Conflict('SOLD_OUT');
  return resolveSale(db, actor, item, { coupon }, 'preview');
}

const pricingFields = sql`case when list_price is not null then jsonb_build_object('kind',price_kind,'retail',list_price::text,'discount',discount::text,'premium',premium::text) end as pricing`;
export const orderFields = sql`${pricingFields},id,sku,kind,title,price::text,promo_cents::text AS "promoCents",group_id,${pendingReview} AS "reviewPending",case when state='reserved' and exists(select 1 from group_sales g where g.tenant=purchases.tenant and g.id=purchases.group_id and g.state='open') then 'forming' when exists(select 1 from order_reversals r where r.tenant=purchases.tenant and r.order_id=purchases.id) then 'revoked' else state end as state, created_at as "createdAt",finished_at as "finishedAt",warranty_days as "warrantyDays",
(select jsonb_build_object('provider',cp.provider,'cents',cp.cents::text) from checkout_payments cp where cp.tenant=purchases.tenant and cp.buyer=purchases.buyer and cp.checkout_id=purchases.request_id and cp.state='applied') as external`;
export async function byRequest(db: Db, { tenant, buyer }: Actor, requestId: string) {
  const [item] = await db.execute(
    sql`select ${orderFields} from purchases where tenant=${tenant} and buyer=${buyer} and channel='store' and request_id=${requestId}`
  );
  return item ?? null;
}
export async function history(db: Db, { tenant, buyer }: Actor, q: string, page: number) {
  const rows =
    await db.execute(sql`select ${orderFields} from purchases where channel='store' and tenant=${tenant} and buyer=${buyer}
 and (strpos(lower(title),lower(${q}))>0 or strpos(id::text,lower(${q}))>0)
 order by created_at desc,id desc offset ${(page - 1) * 20} limit 21`);
  return { orders: rows.slice(0, 20), more: rows.length > 20 };
}
