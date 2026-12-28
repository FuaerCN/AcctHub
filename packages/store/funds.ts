import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { type Actor, Conflict } from './index.ts';

// 同一快照读取代理可用余额和各分店占用，已退费用只作累计展示，不再加回余额。
export async function operatingFunds(db: Db, { tenant, buyer, role }: Actor) {
  if (role !== 'agent') throw new Conflict('FORBIDDEN');
  const [row] = await db.execute(sql`
 with owned as (
  select b.branch,t.slug from branches b join tenants t on t.tenant=b.branch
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
  select b.branch,b.slug,coalesce(t.cost,0) as cost,coalesce(f.held,0) as fees,
   coalesce(f.returned,0) as adjustments from owned b
   left join totals t using(branch) left join charges f using(branch)
 )
 select coalesce((select cents from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}),0)::text as available,
 coalesce(sum(cost),0)::text as procurement,coalesce(sum(fees),0)::text as fees,coalesce(sum(adjustments),0)::text as adjustments,
 coalesce(jsonb_agg(jsonb_build_object('slug',slug,'branch',branch,'procurement',cost::text,'fees',fees::text,'adjustments',adjustments::text) order by slug),'[]'::jsonb) as shops from shops`);
  return row;
}
