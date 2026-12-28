import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { change } from './catalog.ts';
import { type Actor, Conflict, finish } from './index.ts';

// 仅允许修复过期未领取的普通卡单。原卡归回原批次，随该批次退出库存。
const eligible = sql`p.kind='card' and p.channel='store' and p.state='reserved' and p.group_id is null and p.bundle_id is null and p.promo_cents=0 and b.expires_at<=now() and not exists(select 1 from checkout_payments x where x.tenant=p.tenant and x.checkout_id=p.request_id and x.state='applied')`;
const tables = sql`from purchases p join stock_cards c on c.tenant=p.tenant and c.order_id=p.id and c.sku=p.sku join inventory_batches b on b.tenant=c.tenant and b.sku=c.sku and b.id=c.batch_id join offers o on o.tenant=p.tenant and o.sku=p.sku`;
export function failedOrders(db: Db, tenant: string) {
  return db.execute(
    sql`select p.id,p.sku,p.title,p.price::text,o.cost::text,p.created_at as at ${tables} where p.tenant=${tenant} and ${eligible} order by p.created_at,p.id limit 100`
  );
}
export async function expiredOrder(tx: Db, tenant: string, id: string) {
  const [order] = await tx.execute<{ buyer: string; sku: string; cost: string; price: string; old: string }>(
    sql`select p.buyer,p.sku,o.cost::text,p.price::text,c.id::text as old ${tables} where p.tenant=${tenant} and p.id=${id} and ${eligible} for update of p`
  );
  if (!order) throw new Conflict('ORDER_FINAL');
  return order;
}
export async function restore(
  tx: Db,
  a: Actor,
  id: string,
  input:
    | { action: 'refund' }
    | { action: 'manual'; code: string; source?: string; cost?: string }
    | { action: 'retry'; requestId: string }
) {
  const { tenant } = a;
  const order = await expiredOrder(tx, tenant, id);
  if (input.action === 'refund') {
    const result = await finish(tx, { tenant, buyer: order.buyer }, id, 'refunded');
    if (!result) throw new Conflict('ORDER_FINAL');
    return { status: 'refunded', price: order.price };
  }
  return swap(tx, a, id, order, input);
}
export async function swap(
  tx: Db,
  a: Actor,
  id: string,
  order: { sku: string; buyer: string; old: string; price: string },
  input:
    | { action: 'manual'; code: string; source?: string; cost?: string }
    | { action: 'retry'; requestId: string }
) {
  const { tenant } = a;
  const { sku } = order;
  const [item] = await tx.execute(
    sql`select cost::text from offers where tenant=${tenant} and sku=${sku} for update`
  );
  if (input.action === 'manual') {
    if (input.cost !== undefined && input.cost !== item?.cost) throw new Conflict('PRICE_CHANGED');
    await change(tx, a, { mode: 'restock', sku, codes: [input.code], source: input.source });
  }
  const [fresh] = await tx.execute(
    sql`select c.id from stock_cards c join inventory_batches b on b.tenant=c.tenant and b.sku=c.sku and b.id=c.batch_id where c.tenant=${tenant} and c.sku=${sku} and c.order_id is null and c.corrupted_at is null and c.removed_at is null and b.closed_at is null and b.expires_at is null and ${input.action === 'retry' ? sql`b.upstream_request=${input.requestId}` : sql`b.actor=${a.buyer} and b.upstream_request is null`} order by c.id desc limit 1 for update of c`
  );
  if (!fresh) throw new Conflict('SOLD_OUT');
  await tx.execute(
    sql`update stock_cards set order_id=null where tenant=${tenant} and id=${order.old} and order_id=${id}`
  );
  await tx.execute(sql`update stock_cards set order_id=${id} where tenant=${tenant} and id=${fresh.id}`);
  const result = await finish(tx, { tenant, buyer: order.buyer }, id, 'claimed');
  if (!result) throw new Conflict('ORDER_FINAL');
  return { status: 'delivered', price: order.price };
}
