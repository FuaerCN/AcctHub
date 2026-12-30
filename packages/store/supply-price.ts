import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { Conflict } from './conflict.ts';

export const priceInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('quote'),
    prior: z.string().regex(/^[1-9]\d{0,11}$/),
    cents: z.string().regex(/^[1-9]\d{0,11}$/),
    starts: z.iso.datetime().nullable(),
  }),
  z.strictObject({ action: z.enum(['approve', 'cancel']), id: z.uuid() }),
]);
type Party = { tenant: string; buyer: string };

// 沿用下单的加锁次序。对外只返回协议双方可见的字段，供货方不读取下游利润。
async function lockPrice(tx: Db, agreement: string, tenant?: string) {
  const [listing] = await tx.execute<{ tenant: string; sku: string }>(sql`
 select o.tenant,o.sku from supply_agreements a join offers o on (o.tenant,o.sku)=(a.retailer,a.sku)
 where a.id=${agreement} and (${tenant ?? null}::uuid is null or ${tenant ?? null}::uuid in (a.supplier,a.retailer)) for update of o`);
  if (!listing) return;
  const [contract] = await tx.execute<{
    supplier: string;
    retailer: string;
    source: string;
    state: string;
    cents: string;
    valid: boolean;
  }>(sql`
 select supplier,retailer,source,state,cents::text,expires>clock_timestamp() as valid from supply_agreements
 where id=${agreement} and retailer=${listing.tenant} and sku=${listing.sku} for update`);
  if (contract) return { ...contract, sku: listing.sku };
}

export async function changePrice(
  tx: Db,
  actor: Party,
  agreement: string,
  input: z.infer<typeof priceInput>
) {
  const a = await lockPrice(tx, agreement, actor.tenant);
  if (a?.state !== 'active' || !a.valid) throw new Conflict('STALE');
  if (input.action === 'quote') {
    if (a.supplier !== actor.tenant) throw new Conflict('FORBIDDEN');
    if (input.prior !== a.cents || input.cents === a.cents) throw new Conflict('STALE');
    const [proposal] =
      await tx.execute(sql`insert into supply_price_changes(agreement,proposed_by,prior,cents,starts,valid_until)
     select a.id,${actor.buyer},a.cents,${input.cents},${input.starts},a.expires
     from supply_agreements a join offers o on o.tenant=a.supplier and o.sku=a.source
     where a.id=${agreement} and o.cost<=${input.cents}::bigint and o.archived_at is null
     and (${input.starts}::timestamptz is null or (${input.starts}::timestamptz>clock_timestamp() and ${input.starts}::timestamptz<a.expires))
     on conflict do nothing returning id`);
    if (!proposal) throw new Conflict('STALE');
    return { ok: true };
  }
  if (input.action === 'approve' && actor.tenant !== a.retailer) throw new Conflict('FORBIDDEN');
  const [change] = await tx.execute<{
    now: boolean;
  }>(sql`update supply_price_changes set state=${input.action === 'cancel' ? 'cancelled' : 'scheduled'},
   decided_by=${actor.buyer},decided_at=clock_timestamp() where id=${input.id} and agreement=${agreement} and state='pending'
   and prior=${a.cents} returning starts is null or starts<=clock_timestamp() as now`);
  if (!change) throw new Conflict('STALE');
  if (input.action === 'approve') {
    if (change.now) await applyPrice(tx, agreement, input.id, a);
    else {
      // 当前价仅在生效点前有效，即使任务停止也不允许新单继续按旧价占用。
      await tx.execute(sql`update supply_agreements a set expires=c.starts from supply_price_changes c
       where a.id=${agreement} and c.id=${input.id} and c.agreement=a.id`);
    }
  }
  return { ok: true };
}

async function applyPrice(
  tx: Db,
  agreement: string,
  id: string,
  a: NonNullable<Awaited<ReturnType<typeof lockPrice>>>
) {
  const [row] = await tx.execute<{ cents: string; valid: boolean }>(sql`
 select cents::text,valid_until>clock_timestamp() as valid from supply_price_changes
 where agreement=${agreement} and id=${id} and state='scheduled' and (starts is null or starts<=clock_timestamp()) for update`);
  if (!row) return;
  if (a.state !== 'active' || !row.valid) {
    await tx.execute(sql`update supply_price_changes set state='cancelled' where id=${id}`);
    return;
  }
  const [source] = await tx.execute(sql`select 1 from offers where tenant=${a.supplier} and sku=${a.source}
    and cost<=${row.cents} and archived_at is null for share`);
  const [listing] = await tx.execute<{
    loss: boolean;
  }>(sql`update offers set cost=${row.cents},version=version+1,
    published=published and ${!!source} and price-listing_fee(tenant,sku,price)>=${row.cents}::bigint
    where tenant=${a.retailer} and sku=${a.sku}
    returning price-listing_fee(tenant,sku,price)<cost as loss`);
  await tx.execute(sql`update supply_agreements a set first_cents=coalesce(a.first_cents,a.cents),cents=c.cents,expires=c.valid_until
   from supply_price_changes c where a.id=${agreement} and c.id=${id} and c.agreement=a.id`);
  await tx.execute(
    sql`update supply_price_changes set state=${!source || listing.loss ? 'paused' : 'applied'},applied_at=clock_timestamp() where id=${id}`
  );
}

export async function applyDuePrices(db: Db, shop?: string) {
  const rows = await db.execute<{
    id: string;
    agreement: string;
  }>(sql`select c.id,c.agreement from supply_price_changes c
   join supply_agreements a on a.id=c.agreement where c.state='scheduled' and c.starts<=clock_timestamp()
   and (${shop ?? null}::uuid is null or ${shop ?? null}::uuid in (a.supplier,a.retailer)) order by c.starts,c.id limit 25`);
  for (const row of rows)
    await db.transaction(async (tx) => {
      const a = await lockPrice(tx, row.agreement, shop);
      if (a) await applyPrice(tx, row.agreement, row.id, a);
    });
}
