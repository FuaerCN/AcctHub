import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { change, recordCatalog } from './catalog.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';

const revision = z.int().positive().max(2147483646);
export const editProduct = z
  .strictObject({
    sku: z.uuid().optional(),
    version: revision.optional(),
    navigation: z.int().nonnegative(),
    title: z.string().trim().min(1).max(160),
    price: z.string().regex(/^[1-9]\d{0,11}$/),
    cost: z.string().regex(/^(0|[1-9]\d{0,11})$/),
    kind: z.enum(['card', 'license']),
    available: z.int().min(0).max(1000000),
    instant: z.boolean(),
    published: z.boolean(),
    featured: z.boolean(),
    category: z.string().max(50),
    description: z.string().max(2000),
    tags: z.array(z.string().trim().min(1).max(32)).max(12),
    guestPolicy: z.enum(['inherit', 'allow', 'members']).optional(),
    warranty: z.int().min(0).max(3650),
  })
  .refine((x) => !!x.sku === !!x.version);

export async function saveProduct(db: Db, a: Actor, input: z.infer<typeof editProduct>) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`select tenant from tenants where tenant=${a.tenant} for share`);
    const [nav] = await tx.execute(
      sql`select revision,exists(select 1 from jsonb_array_elements(sections) g cross join lateral jsonb_array_elements(g->'categories') c where c->>'source'=${input.category}) as valid from shop_navigation where tenant=${a.tenant}`
    );
    if ((nav?.revision ?? 0) !== input.navigation) throw new Conflict('STALE');
    if (
      (nav || input.category !== '') &&
      !nav?.valid &&
      !(
        await tx.execute(
          sql`select 1 from offers where tenant=${a.tenant} and category=${input.category} limit 1`
        )
      ).length
    )
      throw new Conflict('INVALID');
    const card = input.kind === 'card';
    const { title, price, cost } = input;
    let available = input.available;
    if (input.sku) {
      const [before] = await tx.execute<{ kind: string; available: number }>(
        sql`select kind,available from offers where tenant=${a.tenant} and sku=${input.sku} and archived_at is null for update`
      );
      if (!before || before.kind !== input.kind) throw new Conflict('INVALID');
      if (card) available = before.available;
    } else if (card) available = 0;
    const item = { title, price, cost, available, published: !card && input.published };
    const { sku } = await change(
      tx,
      a,
      input.sku && input.version
        ? { mode: 'update', sku: input.sku, version: input.version, item }
        : { mode: 'create', item, kind: card ? 'card' : undefined }
    );
    await tx.execute(sql`update offers set instant=${input.instant},published=${input.published},featured=${input.featured},category=${input.category},description=${input.description},tags=${JSON.stringify(input.tags)}::jsonb,warranty_days=${input.warranty}
  where tenant=${a.tenant} and sku=${sku}`);
    if (input.guestPolicy === 'inherit') {
      await tx.execute(sql`delete from guest_products where tenant=${a.tenant} and sku=${sku}`);
    } else if (input.guestPolicy) {
      await tx.execute(sql`insert into guest_products(tenant,sku,enabled) values(${a.tenant},${sku},${input.guestPolicy === 'allow'})
       on conflict(tenant,sku) do update set enabled=excluded.enabled`);
    }
    return { sku };
  });
}

export async function archive(db: Db, a: Actor, sku: string, version: number) {
  return db.transaction(async (tx) => {
    const [item] = await tx.execute(
      sql`update offers set published=false,archived_at=clock_timestamp(),version=version+1 where tenant=${a.tenant} and sku=${sku} and version=${version} and archived_at is null and available=0 returning sku`
    );
    if (!item) throw new Conflict('CONFLICT');
    const [active] = await tx.execute(
      sql`select 1 from purchases where tenant=${a.tenant} and sku=${sku} and state='reserved' union all select 1 from checkouts where tenant=${a.tenant} and sku=${sku} and state='pending' limit 1`
    );
    if (active) throw new Conflict('CONFLICT');
    await tx.execute(
      sql`insert into catalog_changes(id,tenant,actor,sku,before_change,after_change) values(gen_random_uuid(),${a.tenant},${a.buyer},${sku},jsonb_build_object('version',${version}::int),jsonb_build_object('archived',true))`
    );
    return { ok: true };
  });
}

export async function cards(db: Db, a: Actor, sku: string) {
  return db.execute(sql`select c.id::text,c.order_id,p.finished_at as sold,b.acquired_at as created,c.corrupted_at is not null as damaged,b.closed_at is not null or coalesce(b.expires_at<=now(),false) as expired
 from stock_cards c join inventory_batches b on (c.tenant,c.sku,c.batch_id)=(b.tenant,b.sku,b.id)
 left join purchases p on p.tenant=c.tenant and p.id=c.order_id where c.tenant=${a.tenant} and c.sku=${sku} and c.removed_at is null order by c.id desc limit 500`);
}
type Inventory = {
  title: string;
  sku: string;
  version: number;
  price: string;
  cost: string;
  available: number;
  kind: 'card' | 'license';
};
export async function removeCard(db: Db, a: Actor, sku: string, id: string) {
  return db.transaction(async (tx) => {
    const fields = sql`sku,title,version,price::text,cost::text,kind,available`;
    const [before] = await tx.execute<Inventory>(
      sql`select ${fields} from offers where tenant=${a.tenant} and sku=${sku} and available>0 and kind='card' for update`
    );
    if (!before) throw new Conflict('UNAVAILABLE');
    const [removed] = await tx.execute(
      sql`update stock_cards set removed_by=${a.buyer},removed_at=clock_timestamp() where tenant=${a.tenant} and sku=${sku} and id=${id} and removed_at is null and order_id is null and id in (select id from sellable_cards where tenant=${a.tenant} and sku=${sku} and id=${id}) returning batch_id`
    );
    if (!removed) throw new Conflict('STALE');
    const [after] = await tx.execute<Inventory>(
      sql`update offers set available=available-1,version=version+1 where tenant=${a.tenant} and sku=${sku} returning ${fields}`
    );
    await recordCatalog(tx, a, before, after);
    return { ok: true };
  });
}
