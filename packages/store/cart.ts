import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { currentCheckout, lockRequest, openCheckout } from './checkout.ts';
import { type Actor, buy, Conflict } from './index.ts';

export const walletCart = z
  .strictObject({
    id: z.uuid().toLowerCase(),
    items: z
      .array(
        z.strictObject({
          sku: z.uuid().toLowerCase(),
          requestId: z.uuid().toLowerCase(),
          expectedCents: z.string().regex(/^[1-9]\d{0,7}$/),
          instant: z.boolean(),
        })
      )
      .min(2)
      .max(10),
  })
  .refine(
    ({ items, id }) =>
      new Set(items.map((i) => i.sku)).size === items.length &&
      new Set([id, ...items.map((i) => i.requestId)]).size === items.length + 1
  );
export function checkoutCart(db: Db, actor: Actor, cmd: z.infer<typeof walletCart>) {
  const { tenant, buyer } = actor;
  const items = [...cmd.items].sort((a, b) => a.sku.localeCompare(b.sku));
  const payload = JSON.stringify(items);
  const total = items.reduce((s, item) => s + BigInt(item.expectedCents), 0n).toString();
  return db.transaction(async (tx) => {
    await lockRequest(tx, actor, cmd.id);
    const [prior] = await tx.execute(
      sql`select items=${payload}::jsonb as same from wallet_carts where tenant=${tenant} and buyer=${buyer} and id=${cmd.id}`
    );
    if (prior && !prior.same) throw new Conflict('REQUEST_CHANGED');
    if (!prior) {
      for (const item of items) {
        await lockRequest(tx, actor, item.requestId);
        const [existing] = await tx.execute(
          sql`select 1 from purchases where tenant=${tenant} and buyer=${buyer} and request_id=${item.requestId} union all select 1 from checkouts where tenant=${tenant} and buyer=${buyer} and request_id=${item.requestId}`
        );
        if (existing) throw new Conflict('REQUEST_CHANGED');
      }
      await tx.execute(
        sql`insert into wallet_carts(tenant,buyer,id,items,total) values(${tenant},${buyer},${cmd.id},${payload}::jsonb,${total})`
      );
    }
    const orders = [];
    for (const item of items) orders.push((await buy(tx, actor, item)).id);
    return { id: cmd.id, total, orders };
  });
}

export const channelCart = z
  .strictObject({ items: walletCart.shape.items, collector: z.uuid().optional() })
  .refine(
    ({ items }) =>
      items.every((i) => i.instant) &&
      new Set(items.map((i) => i.sku)).size === items.length &&
      new Set(items.map((i) => i.requestId)).size === items.length
  );
export function reserveCart(db: Db, actor: Actor, cmd: z.infer<typeof channelCart>, address?: string) {
  const { tenant, buyer } = actor;
  const items = [...cmd.items].sort((a, b) => a.sku.localeCompare(b.sku));
  const head = items[0].requestId;
  if (actor.receiptSku || items.reduce((n, i) => n + BigInt(i.expectedCents), 0n) > 99999999n)
    throw new Conflict('INVALID');
  return db.transaction(async (tx) => {
    for (const item of items) await lockRequest(tx, actor, item.requestId);
    const [prior] = await tx.execute(
      sql`select count(*)::int as n from checkouts where tenant=${tenant} and buyer=${buyer} and cart_head=${head}`
    );
    if (prior.n && prior.n !== items.length) throw new Conflict('REQUEST_CHANGED');
    for (const item of items)
      await openCheckout(tx, actor, { ...item, collector: cmd.collector }, address, head);
    const groups = await tx.execute(
      sql`select count(*)::int as n from checkouts where tenant=${tenant} and buyer=${buyer} and cart_head=${head} and state='pending' group by collector,collection_merchant,collection_providers`
    );
    if (groups.length !== 1 || groups[0].n !== items.length) throw new Conflict('REQUEST_CHANGED');
    return currentCheckout(tx, actor);
  });
}
