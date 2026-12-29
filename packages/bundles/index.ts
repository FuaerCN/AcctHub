import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { FormAnswers } from '../contracts/forms.ts';
import { allocate } from '../money/index.ts';
import { offerForm, replayForms } from '../store/forms.ts';
import { type Actor, buy, Conflict, finish } from '../store/index.ts';

type Line = { sku: string; cost: string; price: string; available: number };
async function lockOffers(db: Db, tenant: string, skus: string[]) {
  const rows = await db.execute<Line>(sql`
   select sku,price::text,cost::text,available from offers
   where tenant=${tenant} and published and not restricted and sku in (${sql.join(
     skus.map((sku) => sql`${sku}`),
     sql`,`
   )})
   order by sku for update`);
  if (rows.length !== skus.length || rows.some((o) => o.available < 1)) throw new Conflict('SOLD_OUT');
  return rows;
}

// 子单最少一分，按各商品在保底金额之上的可分配空间拆分，稳定 SKU 顺序决定尾差。
function split(lines: Line[], total: bigint) {
  const items = lines.map((line) => {
    const floor = BigInt(line.cost) || 1n;
    return { key: line.sku, floor, weight: BigInt(line.price) - floor };
  });
  const margin = total - items.reduce((sum, x) => sum + x.floor, 0n);
  if (
    items.length < 2 ||
    items.some((x) => x.weight < 0n) ||
    margin < 0n ||
    margin >= items.reduce((sum, x) => sum + x.weight, 0n)
  )
    throw new Conflict('PRICE_CHANGED');
  const shares = new Map(allocate(margin, items).map((row) => [row.key, row.cents]));
  return items.map((row) => ({ sku: row.key, price: (row.floor + (shares.get(row.key) ?? 0n)).toString() }));
}

export function createBundle(db: Db, actor: Actor, input: { title: string; price: string; skus: string[] }) {
  if (actor.role !== 'admin') throw new Conflict('FORBIDDEN');
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    const rows = await lockOffers(tx, tenant, input.skus);
    split(rows, BigInt(input.price));
    const [bundle] = await tx.execute<{ sku: string }>(sql`insert into bundles(tenant,title,price,created_by)
    values(${tenant},${input.title},${input.price},${buyer}) returning sku`);
    const parts = rows.map((row) => sql`(${tenant},${bundle.sku},${row.sku})`);
    await tx.execute(sql`insert into bundle_items(tenant,bundle_sku,sku) values ${sql.join(parts, sql`,`)}`);
    return bundle;
  });
}

export function listBundles(db: Db, tenant: string) {
  return db.execute(sql`
  select b.sku,b.title,b.price::text,json_agg(json_build_object('sku',o.sku,'title',o.title,'form',${offerForm}) order by o.sku) as parts,
    bool_and(saleable_stock(o.tenant,o.sku)>0) as available
  from bundles b join bundle_items i on i.tenant=b.tenant and i.bundle_sku=b.sku
  join offers o on o.tenant=i.tenant and o.sku=i.sku
  where b.tenant=${tenant} group by b.tenant,b.sku
  having bool_and(o.published and not o.restricted and o.price>=o.cost) and b.price>=sum(greatest(o.cost,1)) and b.price<sum(o.price)
  order by b.created_at desc,b.sku`);
}

export async function receipt(db: Db, { tenant, buyer }: Actor, request: string) {
  const [sale] = await db.execute<{
    id: string;
    sku: string;
    price: string;
    orders: { id: string; title: string; price: string }[];
  }>(sql`
  select b.id,b.bundle_sku as sku,b.price::text,
  json_agg(json_build_object('id',p.id,'title',p.title,'price',p.price::text) order by p.sku) as orders
  from bundle_sales b join purchases p on p.tenant=b.tenant and p.bundle_id=b.id
  where b.tenant=${tenant} and b.buyer=${buyer} and b.request_id=${request}
  group by b.tenant,b.id`);
  return sale ?? null;
}

export function buyBundle(
  db: Db,
  actor: Actor,
  sku: string,
  requestId: string,
  expectedCents: string,
  forms?: Record<string, FormAnswers>
) {
  if (actor.role !== 'member' && actor.role !== 'agent') throw new Conflict('FORBIDDEN');
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    const key = JSON.stringify(['bundle', tenant, buyer, requestId]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
    const prior = await receipt(tx, actor, requestId);
    if (prior) {
      if (prior.sku !== sku || prior.price !== expectedCents) throw new Conflict('REQUEST_CHANGED');
      if (forms)
        await replayForms(
          tx,
          actor,
          prior.orders.map((o) => o.id),
          { forms }
        );
      return prior;
    }
    const [bundle] = await tx.execute<{ price: string }>(
      sql`select price::text from bundles where tenant=${tenant} and sku=${sku}`
    );
    if (!bundle) throw new Conflict('NOT_FOUND');
    if (bundle.price !== expectedCents) throw new Conflict('PRICE_CHANGED');
    const parts = await tx.execute<{ sku: string }>(
      sql`select sku from bundle_items where tenant=${tenant} and bundle_sku=${sku}`
    );
    const rows = await lockOffers(
      tx,
      tenant,
      parts.map((item) => item.sku)
    );
    if (forms && Object.keys(forms).some((key) => !rows.some((row) => row.sku === key)))
      throw new Conflict('INVALID');
    const prices = split(rows, BigInt(bundle.price));
    const [sale] = await tx.execute<{
      id: string;
    }>(sql`insert into bundle_sales(tenant,buyer,bundle_sku,request_id,price)
   values(${tenant},${buyer},${sku},${requestId},${expectedCents}) returning id`);
    const ids: string[] = [];
    for (const part of prices) {
      const order = await buy(
        tx,
        actor,
        { sku: part.sku, form: forms?.[part.sku], requestId: randomUUID(), expectedCents: part.price },
        'store',
        undefined,
        { id: sale.id, price: part.price }
      );
      ids.push(order.id);
    }
    for (const id of ids) {
      if (!(await finish(tx, actor, id, 'claimed'))) throw new Error('套餐子单未完成');
    }
    const result = await receipt(tx, actor, requestId);
    if (!result) throw new Error('套餐凭据缺失');
    return result;
  });
}
