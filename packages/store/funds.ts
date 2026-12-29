import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { type Actor, Conflict } from './index.ts';

// 同一快照读取代理可用余额和各分店占用，已退费用只作累计展示，不再加回余额。
export async function operatingFunds(db: Db, { tenant, buyer, role }: Actor) {
  if (role !== 'agent') throw new Conflict('FORBIDDEN');
  const [row] = await db.execute(sql`
 with owned as (
  select b.branch,t.slug,shop_capacity(b.parent,b.agent,b.branch) as free,coalesce(c.revision,0) as revision from branches b left join branch_capital c on c.branch=b.branch join tenants t on t.tenant=b.branch
  where b.parent=${tenant} and b.agent=${buyer}
 ), funding as (
  select h.tenant as branch,p.price as amount from owned b join checkouts h on h.tenant=b.branch
   join purchases p on p.id=h.supply_order and p.tenant=${tenant} and p.buyer=${buyer}
   where p.state='reserved' and not p.from_collection
  union all
  select s.retailer,s.cents from supply_steps s join owned b on b.branch=s.retailer
    where s.payer=${tenant} and s.owner_id=${buyer} and s.state='held' and not s.withheld
 ), totals as (
  select branch,sum(amount) as cost from funding group by branch
 ), charges as (
  select branch,sum(cents) filter(where state='held') as held,
   sum(case when state='reversed' then cents else coalesce((select sum(r.cents) from partial_fee_returns r where r.tenant=f.tenant and r.fee=f.id),0) end) as returned from shop_fees f
   where tenant=${tenant} and agent=${buyer} and not withheld group by branch
 ), shops as (
  select b.branch,b.slug,b.free,b.revision,coalesce(t.cost,0) as cost,coalesce(f.held,0) as fees,
   coalesce(f.returned,0) as adjustments from owned b
   left join totals t using(branch) left join charges f using(branch)
 )
 select (coalesce((select cents from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}),0)-case when count(*)>1 then sum(free) else 0 end)::text as available,
 coalesce(sum(cost),0)::text as procurement,coalesce(sum(fees),0)::text as fees,coalesce(sum(adjustments),0)::text as adjustments,
 coalesce(jsonb_agg(jsonb_build_object('slug',slug,'branch',branch,'available',free::text,'revision',revision,'procurement',cost::text,'fees',fees::text,'adjustments',adjustments::text) order by slug),'[]'::jsonb) as shops from shops`);
  return row;
}

export const allocation = z.strictObject({
  branch: z.uuid(),
  revision: z.int().min(0).max(2147483646),
  cents: z.string().regex(/^(0|[1-9]\d{0,11})$/),
});
export function allocateFunds(db: Db, { tenant, buyer, role }: Actor, input: z.infer<typeof allocation>) {
  if (role !== 'agent') throw new Conflict('FORBIDDEN');
  return db.transaction(async (tx) => {
    const [entry] = await tx.execute(
      sql`select coalesce(c.revision,0) as revision,coalesce(c.cents,0)::text as available from branches b left join branch_capital c on c.branch=b.branch where b.parent=${tenant} and b.agent=${buyer} and b.branch=${input.branch} and exists(select from branches where parent=b.parent and agent=b.agent and branch<>b.branch)`
    );
    if (!entry) throw new Conflict('FORBIDDEN');
    if (entry.available === input.cents) return { ok: true };
    if (entry.revision !== input.revision) throw new Conflict('STALE');
    const delta = BigInt(input.cents) - BigInt(String(entry.available));
    await tx.execute(
      sql`insert into capital_moves(parent,agent,branch,revision,amount) values(${tenant},${buyer},${input.branch},${input.revision + 1},${delta.toString()})`
    );
    return { ok: true };
  });
}
