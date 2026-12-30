import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { Conflict } from './conflict.ts';
import { economySnapshot } from './economy.ts';
import type { Actor } from './index.ts';
import { changePrice, type priceInput } from './supply-price.ts';

const amount = z.string().regex(/^[1-9]\d{0,11}$/);
export const invitation = z.strictObject({
  retailer: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9][a-z0-9-]{0,47}$/),
  source: z.uuid().toLowerCase(),
  cents: amount,
  units: z.int().min(1).max(10000),
  depth: z.int().min(0).max(8).default(0),
  expires: z.iso.datetime({ offset: true }),
  responseHours: z.int().min(1).max(720).optional(),
  refundDays: z.int().min(1).max(3650).optional(),
  settlementDays: z.int().min(0).max(365).optional(),
  terms: z.string().trim().max(500).default(''),
});
export const decision = z.strictObject({ version: z.int().positive() });
export const acceptance = decision.extend({
  extraDays: z.int().min(0).max(3650).optional(),
  title: z.string().trim().min(1).max(120),
  price: amount,
});

async function merchant(tx: Db, a: Actor, write = false) {
  if (a.role !== 'admin' || a.duty) throw new Conflict('FORBIDDEN');
  const [shop] = await tx.execute<{ slug: string; balance: string; paused: boolean }>(sql`
   select t.slug,t.paused,shop_capacity(coalesce(b.parent,t.tenant),coalesce(b.agent,u.buyer),t.tenant)::text as balance
   from tenants t join accounts u using(tenant)
   left join branches b on b.branch=t.tenant

   where t.tenant=${a.tenant} and u.buyer=${a.buyer} and u.role='admin' and not u.suspended
    and (b.branch is null or b.administrator=u.buyer) ${write ? sql`for share of u,t` : sql``}`);
  if (!shop) throw new Conflict('FORBIDDEN');
  return shop;
}

export function shopEconomy(db: Db, a: Actor, days: 7 | 30 | 90) {
  return db.transaction(
    async (tx) => {
      const { balance } = await merchant(tx, a);
      return economySnapshot(tx, a.tenant, balance, days);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export function priceDecision(db: Db, a: Actor, id: string, input: z.infer<typeof priceInput>) {
  return db.transaction(async (tx) => {
    if ((await merchant(tx, a, true)).paused && input.action !== 'cancel') throw new Conflict('PAUSED');
    return changePrice(tx, a, id, input);
  });
}

// 真实可售量逐级取最小值。同一来源即使授权多个店铺，也只在成交时占用一次。
export async function partnershipList(db: Db, a: Actor) {
  return db.transaction(
    async (tx) => {
      const { slug: shop, balance } = await merchant(tx, a);
      const products =
        await tx.execute(sql`select o.sku,o.title,o.category,o.price::text,o.cost::text,o.warranty_days as warranty,saleable_stock(o.tenant,o.sku) as available
   from offers o where o.tenant=${a.tenant} and o.kind='license' and o.instant and o.published and not o.restricted
   and not exists(select from consignment_offers c where c.tenant=o.tenant and c.sku=o.sku)
   and not exists(select from asset_rules r where r.tenant=o.tenant and r.sku=o.sku)
   order by o.title,o.sku`);
      const contracts =
        await tx.execute(sql`select r.id,r.version,s.slug as supplier,t.slug as retailer,r.source,o.title,o.category,r.sku,r.cents::text,
   case when q.id is not null then jsonb_build_object('id',q.id,'cents',q.cents::text,'starts',q.starts,'state',q.state,
     'spread',(d.price-listing_fee(d.tenant,d.sku,d.price)-q.cents)::text) end as adjustment,
   r.units,r.used,r.depth,r.warranty,coalesce(q.valid_until,r.expires) as expires,r.state,r.terms,r.response_hours as "responseHours",r.refund_days as "refundDays",r.settlement_days as "settlementDays",r.extra_days as "extraDays",r.retailer=${a.tenant} as incoming,case when s.paused or r.state='ended' or r.expires<=now() or o.cost>r.cents or o.variant<>r.variant or o.warranty_days<r.warranty then 0
   else least(r.units-r.used,saleable_stock(r.supplier,r.source)) end as stock,
   case when not s.paused and d.sku is not null and d.archived_at is null and r.state='active' and r.expires>now() and o.published and not o.restricted then
    jsonb_build_object('follows',d.follows,'local',jsonb_build_object('title',d.title,'category',d.category,'description',d.description,'cover',d.cover,'priority',d.priority,'revision',d.version),
     'source',jsonb_build_object('title',o.title,'category',o.category,'description',o.description,'cover',o.cover,'priority',o.priority,'revision',o.version)) end as preview,
   case when d.published then 'published' else d.listing_state end as "listingState"
   from supply_agreements r join tenants s on s.tenant=r.supplier join tenants t on t.tenant=r.retailer
   join offers o on o.tenant=r.supplier and o.sku=r.source
   left join offers d on d.tenant=r.retailer and d.sku=r.sku and d.tenant=${a.tenant}
   left join supply_price_changes q on q.agreement=r.id and r.state='active' and q.state in ('pending','scheduled')
   where r.supplier=${a.tenant} or r.retailer=${a.tenant}
   order by r.proposed_at desc,r.id`);
      const orders = await tx.execute(sql`select s.id, a.version, o.title, t.slug as partner, s.cents::text,
        s.retailer=${a.tenant} as incoming, s.earned_at+a.refund_days*interval '24 hours'>clock_timestamp() as eligible,coalesce(r.requested_at+a.response_hours*interval '1 hour'<=clock_timestamp(),false) as overdue,r.id is not null and r.approved is null as requested,r.approved as returned,coalesce(r.revision,0) as revision,r.cents::text as amount,
 (s.cents-(select coalesce(sum(cents),0) from supply_refunds where step=s.id and approved))::text as remaining
        from supply_steps s left join lateral(select * from supply_refunds where step=s.id order by revision desc limit 1) r on true join supply_agreements a on s.agreement=a.id
        join offers o on (o.tenant,o.sku)=(s.supplier,s.source)
        join tenants t on t.tenant=case when s.retailer=${a.tenant} then s.supplier else s.retailer end
        where s.state='earned' and (s.supplier=${a.tenant} or s.retailer=${a.tenant})
        order by requested desc,r.requested_at desc nulls last,s.id`);
      const dues = await tx.execute(sql`select debtor,creditor,abs(cents)::text as cents,
      (case when cents>0 then debtor else creditor end)=${a.tenant} as outgoing,
      case when debtor=${a.tenant} then creditor_name else debtor_name end as partner,blocked
      from shop_dues where ${a.tenant} in (debtor,creditor) order by debtor,creditor`);
      const transfers =
        await tx.execute(sql`select s.id,s.debtor,s.creditor,s.reference,s.cents::text,s.sender=${a.tenant} as outgoing,
      t.slug as partner,s.accepted,s.submitted_at as created from shop_settlements s
      join tenants t on t.tenant=case when s.sender=${a.tenant} then s.recipient else s.sender end
      where ${a.tenant} in (s.sender,s.recipient) order by s.accepted is null desc,s.submitted_at desc`);
      return { shop, balance, products, contracts, orders, dues, transfers };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

// 授权深度只可逐级减少。每条新边在确认时再次核对全链状态，绝不修改代理归属。
async function validateChain(
  tx: Db,
  supplier: string,
  source: string,
  retailer: string,
  depth: number,
  expires: string
) {
  const visited = new Set([retailer]);
  let shop = supplier,
    sku = source;
  for (let level = 1; ; level++) {
    if (visited.has(shop)) throw new Conflict('INVALID');
    visited.add(shop);
    const [upstream] = await tx.execute<{ supplier: string; source: string; allowed: boolean }>(sql`
     select supplier,source,state='active' and expires>clock_timestamp() and
     coalesce((select c.valid_until from supply_price_changes c where c.agreement=a.id and c.state='scheduled'),expires)>=${expires}::timestamptz and depth>=${depth + level} as allowed
     from supply_agreements a where retailer=${shop} and sku=${sku} for share`);
    if (!upstream) return;
    if (!upstream.allowed) throw new Conflict('FORBIDDEN');
    shop = upstream.supplier;
    sku = upstream.source;
  }
}

async function sourceItem(tx: Db, supplier: string, source: string, cents: string, units: number) {
  const [item] = await tx.execute<{
    warranty: number;
    variant: string;
    family: string;
    cover: string;
    description: string;
    category: string;
  }>(sql`
   select warranty_days as warranty,variant,family,cover,description,category from offers o
   where tenant=${supplier} and sku=${source} and kind='license' and instant and published and not restricted
   and cost<=${cents} and supply_capacity(o.tenant,o.sku,false)>=${units}
   and not exists(select from consignment_offers c where c.tenant=o.tenant and c.sku=o.sku)
   and not exists(select from asset_rules r where r.tenant=o.tenant and r.sku=o.sku)
   and not exists(select from tenants t where t.tenant=o.tenant and t.paused)
   for update of o`);
  if (!item) throw new Conflict('STALE');
  return item;
}

export function propose(db: Db, a: Actor, input: z.infer<typeof invitation>) {
  return db.transaction(async (tx) => {
    if ((await merchant(tx, a, true)).paused) throw new Conflict('PAUSED');
    const [other] = await tx.execute<{
      tenant: string;
    }>(sql`select tenant from tenants where slug=${input.retailer} and not paused
    and tenant<>${a.tenant} and ${input.expires}::timestamptz>clock_timestamp()`);
    if (!other) throw new Conflict('INVALID');
    const { source, cents, units, depth, expires, terms } = input;
    const item = await sourceItem(tx, a.tenant, source, cents, units);
    await validateChain(tx, a.tenant, source, other.tenant, depth, expires);
    const [inserted] =
      await tx.execute(sql`insert into supply_agreements(supplier,source,proposer,retailer,version,cents,units,depth,warranty,variant,expires,terms,response_hours,refund_days,settlement_days)
    select ${a.tenant}::uuid,${source}::uuid,${a.buyer}::uuid,${other.tenant}::uuid,coalesce(max(version),0)+1,${cents}::bigint,${units}::int,${depth}::int,${item.warranty}::int,${item.variant},${expires}::timestamptz,${terms},${input.responseHours ?? 24},${input.refundDays ?? 30},${input.settlementDays ?? 0}
    from supply_agreements where supplier=${a.tenant} and source=${source} and retailer=${other.tenant}
    on conflict do nothing returning id`);
    if (!inserted) throw new Conflict('CONFLICT');
    return { ok: true };
  });
}

export function accept(db: Db, a: Actor, id: string, input: z.infer<typeof acceptance>) {
  return db.transaction(async (tx) => {
    if ((await merchant(tx, a, true)).paused) throw new Conflict('PAUSED');
    const [row] = await tx.execute<{
      supplier: string;
      source: string;
      state: string;
      cents: string;
      units: number;
      depth: number;
      warranty: number;
      variant: string;
      expires: string;
      valid: boolean;
      accepted_price: string | null;
      extra_days: number;
      accepted_title: string | null;
    }>(sql`select supplier,source,state,cents::text,units,depth,warranty,variant,expires,expires>clock_timestamp() as valid,extra_days,accepted_price::text,accepted_title
    from supply_agreements where id=${id} and retailer=${a.tenant} and version=${input.version} for update`);
    if (!row) throw new Conflict('NOT_FOUND');
    if (
      row.state === 'active' &&
      row.accepted_price === input.price &&
      row.accepted_title === input.title &&
      row.extra_days === (input.extraDays ?? 0)
    )
      return { ok: true };
    if (row.warranty + (input.extraDays ?? 0) > 3650 || !row.valid || row.state !== 'pending')
      throw new Conflict('STALE');
    if (BigInt(row.cents) > BigInt(input.price)) throw new Conflict('BELOW_COST');
    const item = await sourceItem(tx, row.supplier, row.source, row.cents, row.units);
    if (item.warranty !== row.warranty || item.variant !== row.variant) throw new Conflict('STALE');
    await validateChain(tx, row.supplier, row.source, a.tenant, row.depth, row.expires);
    const sku = randomUUID();
    // 此处的 available 为销售配额，实际采购成交后才入账，不虚增自有库存估值。
    await tx.execute(sql`insert into offers(tenant,sku,title,price,cost,available,kind,instant,published,warranty_days,category,cover,description,family,variant)
    values(${a.tenant},${sku},${input.title},${input.price},${row.cents},${row.units},'license',true,true,${row.warranty + (input.extraDays ?? 0)},${item.category},${item.cover},${item.description},${item.family ? sku : ''},${item.variant})`);
    await tx.execute(sql`update supply_agreements set sku=${sku},recipient=${a.buyer},accepted_title=${input.title},
   extra_days=${input.extraDays ?? 0},accepted_price=${input.price},decided_at=clock_timestamp(),state='active' where id=${id}`);
    return { ok: true };
  });
}

export function terminate(db: Db, a: Actor, id: string, input: z.infer<typeof decision>) {
  return db.transaction(async (tx) => {
    await merchant(tx, a, true);
    const [row] =
      await tx.execute(sql`select id from supply_agreements where id=${id} and version=${input.version}
   and ${a.tenant}::uuid in (retailer,supplier)`);
    if (!row) throw new Conflict('NOT_FOUND');
    // 按下游到上游的次序锁住在售商品，再终止新交易；已预留订单继续按冻结条款核销。
    const linked = await tx.execute<{ id: string; retailer: string; sku: string | null }>(sql`
    with recursive related as (select id,retailer,sku,0 as level from supply_agreements where id=${id}
    union all select s.id,s.retailer,s.sku,r.level+1 from related r join supply_agreements s
      on s.supplier=r.retailer and s.source=r.sku where s.state<>'ended' and r.level<8)
    select id,retailer,sku from related order by level desc,id`);
    for (const r of linked) {
      if (r.sku)
        await tx.execute(
          sql`update offers set published=false,version=version+1 where tenant=${r.retailer} and sku=${r.sku} and published`
        );
      const [ended] = await tx.execute<{ sku: string | null }>(
        sql`update supply_agreements set state='ended',ended_at=clock_timestamp() where id=${r.id} and state<>'ended' returning sku`
      );
      // 读取待签记录后，另一事务可能刚确认并生成商品。
      if (!r.sku && ended?.sku)
        await tx.execute(
          sql`update offers set published=false,version=version+1 where tenant=${r.retailer} and sku=${ended.sku}`
        );
    }
    return { ok: true };
  });
}

export const returnAction = z.strictObject({
  action: z.enum(['request', 'approve', 'reject']),
  revision: z.int().positive(),
  cents: amount,
});
export function supplyReturn(
  db: Db,
  a: Actor,
  id: string,
  { action, revision, cents }: z.infer<typeof returnAction>
) {
  return db.transaction(async (tx) => {
    await merchant(tx, a, true);
    const request = action === 'request';
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('supply-return:'||${id},0))`);
    const [step] = await tx.execute(
      sql`select cents,earned_at+(select refund_days from supply_agreements where id=supply_steps.agreement)*interval '24 hours'>clock_timestamp() as eligible from supply_steps where id=${id} and state='earned' and (case when ${request}::boolean then retailer else supplier end)=${a.tenant}`
    );
    if (!step) throw new Conflict('FORBIDDEN');
    const [prior] = await tx.execute(
      sql`select approved,cents::text from supply_refunds where step=${id} and revision=${revision}`
    );
    if (prior && prior.cents !== cents) throw new Conflict('STALE');
    if (request) {
      if (prior) return { ok: true };
      const [allowed] = await tx.execute(
        sql`select 1 from supply_refunds where step=${id} having count(*)+1=${revision} and count(*) filter(where approved is null)=0 and coalesce(sum(cents) filter(where approved),0)+${cents}::bigint<=${step.cents}::bigint`
      );
      if (!step.eligible || !allowed) throw new Conflict('STALE');
      await tx.execute(
        sql`insert into supply_refunds(step,revision,cents,requested_by) values(${id},${revision},${cents},${a.buyer})`
      );
    } else {
      const approve = action === 'approve';
      if (!prior || (prior.approved !== null && prior.approved !== approve)) throw new Conflict('STALE');
      if (prior.approved === null)
        await tx.execute(
          sql`update supply_refunds set approved=${approve},decided_at=clock_timestamp(),decided_by=${a.buyer} where step=${id} and revision=${revision}`
        );
    }
    return { ok: true };
  });
}

export const settlementInput = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('record'),
    debtor: z.uuid(),
    creditor: z.uuid(),
    cents: amount,
    reference: z
      .string()
      .trim()
      .regex(/^[a-zA-Z0-9_.-]{4,80}$/),
  }),
  z.strictObject({ action: z.enum(['confirm', 'decline']), id: z.uuid() }),
]);

export function settleBooks(db: Db, a: Actor, input: z.infer<typeof settlementInput>) {
  return db.transaction(async (tx) => {
    await merchant(tx, a, true);
    if (input.action !== 'record') {
      const [row] = await tx.execute<{ accepted: boolean | null }>(
        sql`select accepted from shop_settlements where recipient=${a.tenant} and id=${input.id} for update`
      );
      if (!row) throw new Conflict('FORBIDDEN');
      const accept = input.action === 'confirm';
      if (row.accepted !== null && row.accepted !== accept) throw new Conflict('STALE');
      if (row.accepted === null)
        await tx.execute(sql`update shop_settlements set accepted=${accept},decided_by=${a.buyer},decided_at=clock_timestamp()
 where id=${input.id} and recipient=${a.tenant} and accepted is null`);
      return { ok: true };
    }
    const { debtor, creditor, cents, reference } = input;
    if (![debtor, creditor].includes(a.tenant) || debtor === creditor) throw new Conflict('FORBIDDEN');
    const recipient = a.tenant === debtor ? creditor : debtor;
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`transfer:${debtor}:${creditor}`},0))`
    );
    const [prior] = await tx.execute(
      sql`select id from shop_settlements where sender=${a.tenant} and recipient=${recipient} and debtor=${debtor} and creditor=${creditor} and reference=${reference} and cents=${cents} and submitted_by=${a.buyer}`
    );
    if (prior) return { ok: true };
    const [entry] =
      await tx.execute(sql`insert into shop_settlements(debtor,creditor,sender,recipient,cents,submitted_by,reference)
 select debtor,creditor,${a.tenant}::uuid,${recipient}::uuid,${cents}::bigint,${a.buyer}::uuid,${reference} from shop_dues
 where debtor=${debtor} and creditor=${creditor} and not blocked and (case when debtor=${a.tenant} then cents else -cents end)>=${cents}::bigint
 on conflict do nothing returning id`);
    if (!entry) throw new Conflict('STALE');
    return { ok: true };
  });
}

export const syncInput = decision.extend({
  follow: z.boolean().optional(),
  field: z.enum(['title', 'category', 'description', 'cover', 'priority']),
  source: z.int().positive(),
  local: z.int().positive(),
});

// 只取确认时预览的字段，任一方已更新则重新预览。保留店铺自己的售价和交付配置。
export function syncListing(db: Db, a: Actor, id: string, input: z.infer<typeof syncInput>) {
  return db.transaction(async (tx) => {
    if ((await merchant(tx, a, true)).paused) throw new Conflict('FORBIDDEN');
    const [contract] = await tx.execute<{ sku: string; supplier: string; source: string }>(sql`
    select sku,supplier,source from supply_agreements where id=${id} and retailer=${a.tenant}
    and version=${input.version} and state='active' and expires>clock_timestamp() for share`);
    if (!contract) throw new Conflict('NOT_FOUND');
    const [source] = await tx.execute<{
      title: string;
      category: string;
      cover: string;
      description: string;
      priority: number;
    }>(sql`
    select o.title,o.category,o.cover,o.description,o.priority from offers o join tenants t using(tenant)
    where o.tenant=${contract.supplier} and o.sku=${contract.source} and o.version=${input.source}
    and o.published and not o.restricted and not t.paused for share of o,t`);
    if (!source) throw new Conflict('STALE');
    const update = {
      priority: sql`priority=${source.priority}`,
      title: sql`title=${source.title}`,
      category: sql`category=${source.category}`,
      cover: sql`cover=${source.cover}`,
      description: sql`description=${source.description}`,
    };
    const patch =
      input.follow === false
        ? sql`follows=array_remove(follows,${input.field}::text)`
        : sql`${update[input.field]},follows=case when ${input.follow === true} then array_append(array_remove(follows,${input.field}::text),${input.field}::text) else array_remove(follows,${input.field}::text) end`;
    const [saved] = await tx.execute(sql`update offers set ${patch},version=version+1
    where tenant=${a.tenant} and sku=${contract.sku} and version=${input.local} and archived_at is null returning sku`);
    if (!saved) throw new Conflict('STALE');
    return { ok: true };
  });
}
