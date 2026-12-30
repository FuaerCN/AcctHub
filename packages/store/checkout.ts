import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { BuyCommand } from '../contracts/store.ts';
import { holdFunds, releaseFunds } from './checkout-holds.ts';
import { Conflict } from './conflict.ts';
import { releaseSupply, reserveSupply } from './consignment.ts';
import { pendingQuota } from './controls.ts';
import { captureForm } from './forms.ts';
import { checkLimit } from './fulfillment.ts';
import { guestAllowed } from './guest-policy.ts';
import type { Actor } from './index.ts';
import { previewSale, resolveSale } from './promotions.ts';

type Hold = {
  cart_head: string | null;
  collector: string | null;
  tenant: string;
  buyer: string;
  request_id: string;
  sku: string;
  coupon: string | null;
  price: string;
  promo_cents: string;
  cost: string;
  discount: string;
  retail: string | null;
  title: string;
  kind: 'card' | 'license';
  warranty_days: number;
  state: string;
  instant: boolean;
  elapsed: boolean;
};
export function lockRequest(db: Db, { tenant, buyer }: Actor, id: string) {
  return db.execute(
    sql`select pg_advisory_xact_lock(hashtextextended(${JSON.stringify([tenant, buyer, id])},0))`
  );
}
export async function lockedCheckout(tx: Db, { tenant, buyer }: Actor, input: BuyCommand) {
  const [hold] =
    await tx.execute<Hold>(sql`select cart_head,collector,tenant,buyer,request_id,sku,title,kind,list_price::text as retail,price::text,cost::text,discount::text,
    promo_cents::text,instant,warranty_days,coupon,state,expires_at<=clock_timestamp() as elapsed
    from checkouts where tenant=${tenant} and buyer=${buyer} and request_id=${input.requestId} for update`);
  if (!hold) return;
  if (
    hold.instant !== (input.instant ?? false) ||
    hold.sku !== input.sku ||
    hold.price !== input.expectedCents ||
    hold.coupon !== (input.coupon ?? null) ||
    hold.promo_cents !== (input.promoCents ?? '0')
  )
    throw new Conflict('REQUEST_CHANGED');
  if (hold.state !== 'pending' || hold.elapsed) throw new Conflict('ORDER_FINAL');
  if (input.form) await captureForm(tx, { tenant, buyer }, input, true);
  return hold;
}
export async function currentCheckout(tx: Db, { tenant, buyer }: Actor) {
  const [row] =
    await tx.execute(sql`select collector,request_id as "requestId",sku,title,kind,list_price::text as retail,discount::text,case when cart_head is null then price::text else (select sum(i.price)::text from checkouts i where (i.tenant,i.buyer,i.cart_head)=(h.tenant,h.buyer,h.request_id)) end as "expectedCents",
    coalesce((select cents from ledger_balances where tenant=h.tenant::text and account='held_wallet:'||h.buyer),0)::text as "walletHeld",instant,coupon,nullif(promo_cents,0)::text as "promoCents",warranty_days as "warrantyDays",expires_at as "expiresAt",
    greatest(0,ceil(extract(epoch from expires_at-clock_timestamp())))::int as "secondsLeft"
    from checkouts h where (cart_head is null or cart_head=request_id) and tenant=${tenant} and buyer=${buyer} and state='pending' and expires_at>clock_timestamp()`);
  return row ?? null;
}

type Pending = Pick<Hold, 'tenant' | 'buyer' | 'request_id' | 'sku' | 'coupon'>;
async function release(tx: Db, head: Pending, state: 'cancelled' | 'expired') {
  const lines = await tx.execute<Pending>(
    sql`select tenant,buyer,request_id,sku,coupon from checkouts where tenant=${head.tenant} and buyer=${head.buyer} and coalesce(cart_head,request_id)=${head.request_id} and state='pending' order by sku for update`
  );
  for (const h of lines) await releaseOne(tx, h, state);
}
async function releaseOne(tx: Db, h: Pending, state: 'cancelled' | 'expired') {
  const { tenant, buyer, sku, coupon } = h;
  await releaseSupply(tx, tenant, buyer, h.request_id);
  await releaseFunds(tx, h, h.request_id);
  await tx.execute(
    sql`update offers set available=available+1,version=version+1 where tenant=${tenant} and sku=${sku}`
  );
  if (coupon)
    await tx.execute(sql`update coupons set remaining=remaining+1 where tenant=${tenant} and code=${coupon}`);
  await tx.execute(
    sql`update checkouts set state=${state},closed_at=clock_timestamp() where tenant=${tenant} and buyer=${buyer} and request_id=${h.request_id}`
  );
}
export async function cancelCheckout(db: Db, { tenant, buyer }: Actor, id: string) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<Pending & { state: string }>(
      sql`select tenant,buyer,request_id,sku,coupon,state from checkouts where tenant=${tenant} and buyer=${buyer} and request_id=(select coalesce(cart_head,request_id) from checkouts where tenant=${tenant} and buyer=${buyer} and request_id=${id}) for update`
    );
    if (!row) return false;
    if (row.state === 'paid') throw new Conflict('ORDER_FINAL');
    if (row.state === 'pending') await release(tx, row, 'cancelled');
    return true;
  });
}
export async function expireCheckouts(db: Db) {
  // 每次只持有一笔预留的锁，避免不同租户和商品之间的交叉等待。
  for (let i = 0; i < 100; i++) {
    const found = await db.transaction(async (tx) => {
      const [row] = await tx.execute<Pending>(
        sql`select tenant,buyer,request_id,sku,coupon from checkouts where state='pending' and (cart_head is null or cart_head=request_id) and expires_at<=clock_timestamp() order by expires_at limit 1 for update skip locked`
      );
      if (!row) return false;
      await release(tx, row, 'expired');
      return true;
    });
    if (!found) break;
  }
}

export async function openCheckout(
  db: Db,
  actor: Actor,
  input: BuyCommand,
  address?: string,
  cartHead?: string
) {
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    await lockRequest(tx, actor, input.requestId);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`checkout:${tenant}:${buyer}`},0))`);
    if (actor.receiptSku) {
      if (actor.receiptSku !== input.sku || input.promoCents) throw new Conflict('FORBIDDEN');
      const [bound] =
        await tx.execute(sql`update guest_receipts set request_id=${input.requestId} where tenant=${tenant} and buyer=${buyer} and sku=${input.sku}
     and (request_id=${input.requestId} or (request_id is null and created_at>clock_timestamp()-interval '30 minutes')) returning buyer`);
      if (!bound) throw new Conflict('FORBIDDEN');
    }
    const existing = await lockedCheckout(tx, actor, input);
    if (existing) {
      if (existing.cart_head !== (cartHead ?? null)) throw new Conflict('REQUEST_CHANGED');
      const current = await currentCheckout(tx, actor);
      if (current?.collector !== (input.collector ?? null)) throw new Conflict('REQUEST_CHANGED');
      return current;
    }
    if (
      (
        await tx.execute(
          sql`select 1 from purchases where tenant=${tenant} and buyer=${buyer} and request_id=${input.requestId}`
        )
      ).length
    )
      throw new Conflict('ORDER_FINAL');
    if (actor.receiptSku && !(await guestAllowed(tx, tenant, input.sku))) throw new Conflict('FORBIDDEN');
    await pendingQuota(tx, actor, address);
    const [open] = await tx.execute<Pending & { elapsed: boolean }>(
      sql`select tenant,buyer,request_id,sku,coupon,expires_at<=clock_timestamp() as elapsed from checkouts where tenant=${tenant} and buyer=${buyer} and state='pending' and (cart_head is null or cart_head=request_id) and (${cartHead ?? null}::uuid is null or cart_head is distinct from ${cartHead ?? null}) for update`
    );
    if (open) {
      if (!open.elapsed) throw new Conflict('CONFLICT');
      // 两位买家在超时后互换商品或优惠券时，统一先锁商品，再按券码排序。
      if (open.sku !== input.sku || (open.coupon && input.coupon && open.coupon !== input.coupon)) {
        await tx.execute(sql`select sku from offers where tenant=${tenant}
          and sku in (${open.sku},${input.sku}) order by sku for update`);
        if (open.coupon && input.coupon && open.coupon !== input.coupon)
          await tx.execute(sql`select code from coupons where tenant=${tenant}
            and code in (${open.coupon},${input.coupon}) order by code for update`);
      }
      await release(tx, open, 'expired');
    }
    await checkLimit(tx, tenant, 'reserve');
    const [item] = await tx.execute<{
      price: string;
      retail: string;
      cost: string;
      title: string;
      kind: string;
      instant: boolean;
      warranty_days: number;
    }>(sql`select title,kind,instant,warranty_days,cost::text,price::text as retail,retail_price(tenant,${buyer},price,cost,member_bps)::text as price
      from offers where tenant=${tenant} and sku=${input.sku} and published and not restricted and saleable_stock(tenant,sku)>0 for update`);
    if (!item) throw new Conflict('SOLD_OUT');
    if (item.instant !== (input.instant ?? false)) throw new Conflict('STALE');
    if (item.kind === 'card' && !(await reservable(tx, tenant, input.sku))) throw new Conflict('SOLD_OUT');
    const { price, discount } = await resolveSale(tx, actor, item, input, 'purchase');
    if (price !== input.expectedCents) throw new Conflict('PRICE_CHANGED');
    await captureForm(tx, actor, input, false);
    const supply = await reserveSupply(
      tx,
      tenant,
      input.sku,
      item.cost,
      item.instant,
      input.acceptStandby === true,
      input.collector
    );
    if (cartHead && supply) throw new Conflict('INVALID');
    await tx.execute(sql`insert into checkouts(cart_head,withheld,collector,supply_order,source_address,instant,list_price,tenant,buyer,request_id,sku,title,kind,price,cost,discount,coupon,promo_cents,warranty_days)
      values(${cartHead ?? null},${input.acceptStandby ?? false},${input.collector ?? null},${supply},${address ?? null},${item.instant},${item.retail},${tenant},${buyer},${input.requestId},${input.sku},${item.title},${item.kind},${price},${item.cost},${discount},${input.coupon ?? null},${input.promoCents ?? '0'},${item.warranty_days})`);
    if (input.promoCents) await holdFunds(tx, actor, input.requestId, 'promo', BigInt(input.promoCents));
    await tx.execute(
      sql`update offers set available=available-1,version=version+1 where tenant=${tenant} and sku=${input.sku}`
    );
    return currentCheckout(tx, actor);
  });
}

async function reservable(tx: Db, tenant: string, sku: string) {
  const [stock] =
    await tx.execute(sql`select exists(select 1 from sellable_cards where tenant=${tenant} and sku=${sku}
        and (expires_at is null or expires_at>clock_timestamp()+interval '15 minutes')
        offset (select count(*) from checkouts where tenant=${tenant} and sku=${sku} and state='pending') limit 1) as ready`);
  return Boolean(stock.ready);
}

// 只读提示不占库存。成交仍在原事务内复核所有限制。
export function preflight(db: Db, actor: Actor, sku: string, coupon?: string) {
  const { tenant, buyer } = actor;
  return db.transaction(
    async (tx) => {
      const [row] = await tx.execute<{
        available: number;
        kind: string;
        paused: boolean;
        balance: string;
        instant: boolean;
        warranty: number;
        hasForm: boolean;
        price: string;
        days: number;
        review: string;
        cap: string;
        credit: string;
      }>(sql`
   select (select coalesce(max(cents),0)::text from ledger_balances where tenant=o.tenant::text and account=${`promo:${buyer}`}) as credit,greatest(o.cost,1)::text as cap, saleable_stock(o.tenant,o.sku) as available,o.kind,t.paused,o.instant,o.warranty_days as warranty,
   retail_price(o.tenant,${buyer},o.price,o.cost,o.member_bps)::text as price,
   coalesce((select cents from ledger_balances where tenant=o.tenant::text and account=${`wallet:${buyer}`}),0)::text as balance,
   coalesce((select jsonb_array_length(fields)>0 from purchase_forms where tenant=o.tenant and sku=o.sku order by revision desc limit 1),false) as "hasForm",
   coalesce((select review_cents from fulfillment_limits where tenant=o.tenant order by version desc limit 1),0)::text as review,
   case when kind='card' then service_days else coalesce((select days from asset_rules where tenant=o.tenant and sku=o.sku order by revision desc limit 1),0) end as days
   from offers o join tenants t using(tenant) where o.tenant=${tenant} and o.sku=${sku} and published and not restricted and o.price>=o.cost`);
      if (!row?.available) throw new Conflict('SOLD_OUT');
      if (row.paused) throw new Conflict('PAUSED');
      await checkLimit(tx, tenant, 'reserve');
      if (
        row.kind === 'card' &&
        !(
          await tx.execute(sql`select 1 from sellable_cards where tenant=${tenant} and sku=${sku}
     offset (select count(*) from checkouts where tenant=${tenant} and sku=${sku} and state='pending') limit 1`)
        ).length
      )
        throw new Conflict('SOLD_OUT');
      const total = coupon ? (await previewSale(tx, actor, sku, coupon)).price : row.price;
      const { cap, credit, ...summary } = row;
      // 以折后全额对应的服务费保守预留，实际成交仍按扣减消费金后的实付核算。
      const [fees] =
        BigInt(credit) > 0n
          ? await tx.execute<{ amount: string }>(
              sql`select listing_fee(${tenant},${sku},${total}::bigint)::text as amount`
            )
          : [];
      const margin = BigInt(total) - BigInt(cap) - BigInt(fees?.amount ?? 0);
      const promo = BigInt(credit) < margin ? BigInt(credit) : margin;
      return {
        ...summary,
        promoAvailable: String(promo > 0n ? promo : 0n),
        price: total,
        review: BigInt(row.review) > 0n && BigInt(total) >= BigInt(row.review),
        reservable: row.kind !== 'card' || (await reservable(tx, tenant, sku)),
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
