import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { operatingStatement } from '../finance/reports.ts';

// 可用资金取店主在本店的专款，冻结按具体业务的原店铺聚合，不跨店分摊代理余额。
export async function economySnapshot(tx: Db, tenant: string, available: string, days: number) {
  const [period] = await tx.execute<{ from: string; to: string }>(sql`select
 to_char((now() at time zone 'UTC')::date+1-${days}::int,'YYYY-MM-DD') as "from",
 to_char((now() at time zone 'UTC')::date+1,'YYYY-MM-DD') as "to"`);
  const result = await operatingStatement(tx, tenant, period);
  const [funds] = await tx.execute(sql`
 with reserved as (
  select p.price as cost from checkouts h join purchases p on p.id=h.supply_order
   join branches b on b.branch=h.tenant and b.parent=p.tenant and b.agent=p.buyer
   where h.tenant=${tenant} and p.state='reserved' and not p.from_collection
  union all select cents from supply_steps where retailer=${tenant} and state='held' and not withheld
 ), required as (
  select o.sku,coalesce(a.cents,c.cents,0)+listing_fee(o.tenant,o.sku,o.price) as amount
  from offers o
  left join supply_agreements a on (a.retailer,a.sku)=(o.tenant,o.sku)
  left join consignment_offers c on (c.tenant,c.sku)=(o.tenant,o.sku)
  where o.tenant=${tenant} and o.published and not o.restricted and o.available>0
    and supply_capacity(o.tenant,o.sku,false)>0
    and coalesce((collection_target(o.tenant,o.sku,o.price)->>'standby')::boolean,true)
 ), dues as (
  select case when debtor=${tenant} then cents else -cents end as due from shop_dues
   where ${tenant} in (debtor,creditor)
 )
 select
  (select coalesce(sum(cost),0)::text from reserved) as frozen,
  (select coalesce(sum(cents),0)::text from shop_fees where branch=${tenant} and state='held' and not withheld) as "feeHold",
  (select coalesce(sum(-due),0)::text from dues where due<0) as receivable,
  (select coalesce(sum(due),0)::text from dues where due>0) as payable,
  greatest(coalesce(max(amount),0)-${available}::bigint,0)::text as gap,
  count(*) filter(where amount>${available}::bigint)::int as affected
 from required`);
  return { ...period, ...result, ...funds, available };
}
