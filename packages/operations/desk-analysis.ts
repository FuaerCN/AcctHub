import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

export const analysisQuery = z.strictObject({
  days: z.enum(['7', '30', '90']).default('30'),
  by: z.enum(['sku', 'batch']).default('sku'),
  sku: z.uuid().optional(),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});

// 同一个发起时段的订单跟踪到当前状态。只有首次使用收银台的订单才有独立的未支付阶段。
// 每笔凭证按唯一事件键归属一笔订单，先按订单汇总，再关联首发卡批次，防止换卡和多层分佣彼此相乘。
export async function deskAnalysis(
  db: Db,
  tenant: string,
  { days, by, sku, page }: z.infer<typeof analysisQuery>
) {
  const batch = by === 'batch';
  const rows = await db.execute(sql`with period as (
  select ((statement_timestamp() at time zone 'UTC')::date-(${Number(days)}::int-1))::timestamp at time zone 'UTC' as since
 ), starts as (
  select c.sku,c.order_id as id,false as direct from checkouts c,period
  where c.tenant=${tenant} and c.created_at>=period.since ${sku ? sql`and c.sku=${sku}` : sql``}
  union all
  select p.sku,p.id,true from purchases p,period
  where p.tenant=${tenant} and p.created_at>=period.since ${sku ? sql`and p.sku=${sku}` : sql``}
   and not exists(select 1 from checkouts c where c.tenant=p.tenant and c.order_id=p.id)
 ), paid as (
  select p.id,p.sku,p.state,p.kind,p.created_at from starts s join purchases p on p.id=s.id and p.sku=s.sku where p.tenant=${tenant}
 ), ${orderBook(tenant)}, facts as (
  select s.sku,s.direct,p.id,p.state,r.order_id as revoked,b.sales,coalesce(b.cost,0)+coalesce(ch.net_fee,0) as cost,b.refunds,b.commission,b.incentives,b.compensation,b.replacements,
  ${batch ? sql`card.batch_id` : sql`null::uuid`} as batch, case when p.state='claimed' and r.order_id is null and batch.acquired_at<=p.created_at then extract(epoch from p.created_at-batch.acquired_at)/86400 end as age
  from starts s left join paid p on p.id=s.id
  left join order_charges ch on ch.tenant=${tenant} and ch.id=p.id
  left join book b on b.id=p.id
  left join order_reversals r on r.tenant=${tenant} and r.order_id=p.id
  left join stock_cards card on card.tenant=${tenant} and card.sku=p.sku and p.kind='card' and card.id=coalesce(
    (select e.old_card from support_events e where e.tenant=${tenant} and e.order_id=p.id and e.action='replace' order by e.revision limit 1),
    (select c.id from stock_cards c where c.tenant=${tenant} and c.order_id=p.id)
  )
  left join inventory_batches batch on batch.tenant=card.tenant and batch.sku=card.sku and batch.id=card.batch_id

 ), sums as (
  select sku,batch,round(avg(age),2)::float as age,count(*) filter(where direct)::int as direct,count(*)::int as started,count(id)::int as paid,
   count(*) filter(where state='claimed')::int as claimed,
   count(*) filter(where state='claimed' and revoked is null)::int as retained,
   coalesce(sum(sales),0) as sales,coalesce(sum(cost),0) as cost,coalesce(sum(refunds),0) as refunds,
   coalesce(sum(commission),0) as commission,coalesce(sum(incentives),0) as incentives,
   coalesce(sum(compensation),0) as compensation,coalesce(sum(replacements),0) as replacements
  from facts group by grouping sets ((sku,batch),())
 ), shown as (
  select * from sums where sku is null
  union all
  (select * from sums where sku is not null order by sales desc,sku,batch nulls last limit 21 offset ${(page - 1) * 20})
 )
 select s.sku,s.batch,s.age,case when s.sku is null or ${!batch} then (select coalesce(sum(v.hits),0)::float from product_views v,period where v.tenant=${tenant} and v.day>=(period.since at time zone 'UTC')::date and (s.sku is null or v.sku=s.sku) ${sku ? sql`and v.sku=${sku}` : sql``}) end as views,o.title,s.direct,s.started,s.paid,s.claimed,s.retained,s.sales::text,s.cost::text,s.refunds::text,
 s.commission::text,s.incentives::text,s.compensation::text,s.replacements::text,
 (s.sales-s.cost-s.commission-s.incentives-s.compensation-s.replacements)::text as profit
 from shown s left join offers o on o.tenant=${tenant} and o.sku=s.sku
 order by s.sku is null desc,s.sales desc,s.sku,s.batch nulls last`);
  const journey = await db.execute(sql`with stages as (
 select v.visit,v.source,min(v.first_seen) as seen,bool_or(s.request_id is not null) as started,
 bool_or(p.id is not null) as paid,bool_or(p.state='claimed') as claimed,
 bool_or(p.state='refunded' or r.order_id is not null or exists(select from partial_refunds f where f.tenant=v.tenant and f.order_id=p.id and f.state='succeeded')) as refunded
 from product_visits v left join visit_starts s using(tenant,visit,sku)
 left join purchases p on (p.tenant,p.buyer,p.request_id,p.sku)=(s.tenant,s.buyer,s.request_id,s.sku)
 left join order_reversals r on r.tenant=p.tenant and r.order_id=p.id
 where v.tenant=${tenant} and v.first_seen>=((statement_timestamp() at time zone 'UTC')::date-(${Number(days)}::int-1))::timestamp at time zone 'UTC' ${sku ? sql`and v.sku=${sku}` : sql``}
 group by v.visit,v.source
 ), unique_visits as (
 select visit,(array_agg(source order by seen,source))[1] as source,bool_or(started) started,bool_or(paid) paid,bool_or(claimed) claimed,bool_or(refunded) refunded from stages group by visit
 ) select source,count(*)::int visitors,count(*) filter(where started)::int started,count(*) filter(where paid)::int paid,count(*) filter(where claimed)::int claimed,count(*) filter(where refunded)::int refunded from unique_visits group by source order by visitors desc,source`);
  return { journey, total: rows[0], items: rows.slice(1, 21), more: rows.length > 21 };
}

// 调用方提供 paid 订单集合，客户和商品分析共用凭证范围与借贷方向。
export function orderBook(tenant: string) {
  return sql`refs as (
  select id,n||':'||id as event from paid cross join (values
   ('sale'),('cost'),('refund'),('promo_refund'),('reversal'),('promo_reverse'),('promo_reward'),('promo_revoke'),('service_credit')
  ) e(n)
  union all
  select p.id,n||':'||p.id||':'||c.beneficiary from paid p join commission_plan c
   on c.tenant=${tenant} and c.purchase=p.id cross join (values ('commission'),('clawback')) e(n)
  union all
  select r.order_id,n||':'||r.id from partial_refunds r join paid p on p.id=r.order_id
   cross join (values ('partial_wallet'),('partial_channel')) e(n) where r.tenant=${tenant}
  union all
  select p.id,'processing:'||f.channel||':'||f.reference from paid p join checkouts c on c.tenant=${tenant} and c.order_id=p.id and c.cart_head is null join checkout_payments x on x.tenant=c.tenant and x.buyer=c.buyer and x.checkout_id=c.request_id and x.state='applied' join processing_fees f on f.tenant=x.tenant and f.channel=x.provider and f.topup=x.receipt_id
  union all
  select i.order_id,i.event from incentive_returns i join paid p on p.id=i.order_id where i.tenant=${tenant}
  union all
  select c.id,c.rebate from order_rebates c join paid p using(id) where c.tenant=${tenant} and c.rebate is not null
  union all
  select p.id,'warranty:'||p.id||':'||e.revision from paid p join support_events e
   on e.tenant=${tenant} and e.order_id=p.id and e.action='replace'
 ), book as (
  select id,
   sum(case when credit='sales' then cents when debit='sales' then -cents else 0 end) as sales,
   sum(case when debit in ('cost_of_sales','processing_expense') then cents when credit='cost_of_sales' then -cents else 0 end)+coalesce((select sum(div(l.cents*x.cumulative,x.total)-div(l.cents*(x.cumulative-x.cents),x.total)) from checkouts c join payment_parts x on (x.tenant,x.buyer,x.checkout_id)=(c.tenant,c.buyer,c.request_id) and x.state='applied' join processing_fees f on f.tenant=x.tenant and f.channel=x.provider and f.topup=x.receipt_id join ledger_entries l on l.tenant=f.tenant::text and l.event='processing:'||f.channel||':'||f.reference and l.debit='processing_expense' where c.tenant=${tenant} and c.order_id=refs.id and c.cart_head is not null),0) as cost,
   sum(case when debit in ('unearned','sales') and (split_part(credit,':',1) in ('wallet','promo') or split_part(event,':',1)='partial_channel') then cents else 0 end) as refunds,
   sum(case when debit='commission' then cents when credit='commission' then -cents else 0 end) as commission,
   sum(case when debit='promo_expense' then cents when credit='promo_expense' then -cents else 0 end) as incentives,
   sum(case when debit='service_cost' then cents else 0 end) as compensation,
   sum(case when debit='warranty_cost' then cents else 0 end) as replacements
  from refs join ledger_entries using(event) where tenant=${tenant} group by id
 )`;
}

export async function recordView(db: Db, tenant: string, sku: string) {
  await db.execute(sql`with counted as (insert into product_views(tenant,sku,day,hits)
 select tenant,sku,(now() at time zone 'UTC')::date,1 from offers join tenants using(tenant)
 where tenant=${tenant} and sku=${sku} and published and not restricted and not paused and archived_at is null
 on conflict(tenant,day,sku) do update set hits=product_views.hits+1 returning tenant,sku) insert into product_visits(tenant,sku,visit,source) select tenant,sku,nullif(current_setting('accthub.visit',true),'')::uuid,current_setting('accthub.visit_source',true) from counted where nullif(current_setting('accthub.visit',true),'') is not null on conflict do nothing`);
}

export async function expireVisits(db: Db) {
  await db.execute(
    sql`delete from product_visits where (tenant,visit,sku) in (select tenant,visit,sku from product_visits where first_seen<now()-interval '91 days' order by first_seen limit 2000)`
  );
}
