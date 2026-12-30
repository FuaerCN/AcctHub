import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { dailyReport } from '../finance/reports.ts';
import { type Actor, Conflict } from '../store/index.ts';
import { orderBook } from './desk-analysis.ts';

const page = z.coerce.number().int().min(1).max(100000).default(1);
const text = (n: number) =>
  z
    .string()
    .trim()
    .max(n)
    .refine((v) => !v.includes('\0'));
const revision = z.number().int().min(0).max(2147483646);
export const peopleQuery = z.strictObject({ q: text(254).default(''), page });
export const noteInput = z.strictObject({ tag: text(40), note: text(300), revision });
const topic = z.enum([
  'funding',
  'payment',
  'chain',
  'refund',
  'supply',
  'fulfillment',
  'support',
  'inventory',
  'finance',
  'statement',
  'mail',
  'hook',
  'job',
]);
export const incidentQuery = z.strictObject({ kind: topic.optional(), page });
export const incidentInput = z.strictObject({
  kind: topic,
  ref: text(256).refine((v) => v.length > 0),
  revision,
  action: z.enum(['take', 'escalate', 'review']),
  note: text(300).refine((v) => v.length > 0),
});
const read = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
const masked = sql`left(a.email,1)||'***@'||split_part(a.email,'@',2)`;

export function overview(db: Db, tenant: string) {
  return db.transaction(async (tx) => {
    const [calendar] = await tx.execute<{ first: string; today: string; tomorrow: string }>(sql`
    select (d-6)::text as first,d::text as today,(d+1)::text as tomorrow
    from (select (transaction_timestamp() at time zone 'UTC')::date d) t`);
    const [week, ...days] = await dailyReport(tx, tenant, { from: calendar.first, to: calendar.tomorrow });
    const [store] = await tx.execute(sql`
   select brand<>'' as branded, paused,
    exists(select 1 from offers where tenant=t.tenant) as catalog,
    exists(select 1 from offers where tenant=t.tenant and published and saleable_stock(tenant,sku)>0 and price>=cost and not restricted) as stocked,
    (exists(select 1 from stripe_merchants where tenant=t.tenant)
      or exists(select 1 from gateway_merchants where tenant=t.tenant)
      or exists(select 1 from usdt_topups where tenant=t.tenant and state='paid')) as merchant,
    exists(select 1 from purchases where tenant=t.tenant and state='claimed') as delivered,
    (select count(*)::int from purchases where tenant=t.tenant and created_at>=${calendar.today}::date::timestamp at time zone 'UTC') as orders,
    (select coalesce(sum(cents),0)::text from ledger_balances where tenant=t.tenant::text and account like 'wallet:%') as wallets,
    (select coalesce(sum(cents),0)::text from ledger_balances where tenant=t.tenant::text and account='unearned') as unearned,
    owned_stock(t.tenant)::text as stock,
    (select checked_at from finance_status where tenant=t.tenant) as checked
   from tenants t where tenant=${tenant}`);
    return { store, week, days };
  }, read);
}

// 每个来源只暴露业务标识、金额和重试次数。已解决的事实自动退出待办，处理记录独立保留。
function sources(tenant: string) {
  return sql`
   select 'funding' as kind,r.provider||':'||r.payment as ref,0 as priority,r.created_at as opened,
    r.cents::text as amount,0 as attempts,r.receipt_id as receipt,r.provider,
    case when x.state='applied' then c.order_id end as purchase, c.sku,
    case when x.state='applied' then 'funding' else 'unallocated' end as reason
   from checkout_refunds r join checkout_payments x on (x.tenant,x.buyer,x.request_id)=(r.tenant,r.buyer,r.payment)
   join checkouts c on (c.tenant,c.buyer,c.request_id)=(x.tenant,x.buyer,x.checkout_id)
   where r.tenant=${tenant} and r.destination is null
   union all
   select kind,ref,case when actionable then 0 else 1 end,opened,cents::text,0,null,null,purchase,null,kind from trade_tasks where tenant=${tenant}
   union all
   select 'refund','partial:'||id,0,created_at,channel::text,attempts,null,null,order_id,null,'unknown'
   from partial_refunds where tenant=${tenant} and state='pending' and channel>0 and created_at<=now()-interval '10 minutes'
   union all
   select 'payment',id::text,0,created_at,cents::text,attempts,id,'stripe',null,null,'payment' from topups
    where tenant=${tenant} and state in ('unknown','pending') and review_needed
   union all
   select 'payment',id::text,0,created_at,cents::text,0,id,'alipay',null,null,'alipay' from alipay_topups
    where tenant=${tenant} and state='unknown' and created_at<=now()-interval '5 minutes'
   union all
   select 'chain',id::text,1,created_at,cents::text,checks,id,'usdt',null,null,case when automatic then 'late' else 'chain' end from usdt_topups
    where tenant=${tenant} and state='review' and (not automatic or next_check<=now()-interval '5 minutes' or expires_at<=now())
   union all
   select 'refund','stripe:'||topup,0,created_at,cents::text,attempts,topup,'stripe',null,null,case when state='failed' then 'failed' else 'refund' end from stripe_returns
    where tenant=${tenant} and (state='failed' or (resolved_at is null and created_at<=now()-interval '10 minutes'))
   union all
   select 'refund',provider||':'||topup,0,created_at,cents::text,attempts,topup,provider,null,null,case when state='failed' then 'failed' else 'refund' end from channel_returns
    where tenant=${tenant} and (state='failed' or (resolved_at is null and created_at<=now()-interval '10 minutes'))
   union all
   select 'refund','usdt:'||topup,0,created_at,cents::text,checks,topup,'usdt',null,null,case when state='failed' then 'failed' else 'refund' end from usdt_returns
    where tenant=${tenant} and (state='failed' or (resolved_at is null and created_at<=now()-interval '10 minutes'))
   union all
   select 'supply',request_id::text,0,created_at,cents::text,0,null,null,null,sku,case when state='review' then 'review' else 'supply' end from upstream_orders
    where tenant=${tenant} and (state='review' or (state='unknown' and created_at<=now()-interval '2 minutes'))
   union all
   select 'fulfillment',p.id::text,1,r.requested_at,p.price::text,0,null,null,p.id,p.sku,'fulfillment'
   from fulfillment_reviews r join purchases p on (p.tenant,p.id)=(r.tenant,r.order_id)
   left join fulfillment_approvals a on (a.tenant,a.order_id)=(r.tenant,r.order_id)
   where r.tenant=${tenant} and p.state='reserved' and a.actor is null
   union all
   select 'support',e.order_id::text,1,e.created_at,p.price::text,0,null,null,e.order_id,p.sku,'support'
   from (select distinct on(order_id) tenant,order_id,created_at,staff,action from support_events
     where tenant=${tenant} order by order_id,revision desc) e join purchases p on (p.tenant,p.id)=(e.tenant,e.order_id)
   where e.action='message' and not e.staff
    and not exists(select 1 from order_reversals r where (r.tenant,r.order_id)=(e.tenant,e.order_id))
   union all
   select 'inventory',sku::text,2,null,null,0,null,null,null,sku,'inventory' from offers where tenant=${tenant} and published and available=0
   union all
   select 'finance',tenant::text,0,checked_at,null,0,null,null,null,null,'finance' from finance_status where tenant=${tenant} and issues>0
   union all
   select 'statement',channel||':'||day,0,checked_at,null,0,null,channel,null,null,'statement' from (
    select distinct on(channel,day) channel,day,issues,checked_at from statement_checks
    where tenant=${tenant} order by channel,day,checked_at desc,id desc
   ) reports where issues>0
   union all
   select 'mail',id::text,2,due_at,null,attempts,null,null,null,null,'mail' from mail_outbox where tenant=${tenant} and status='dead'
   union all
   select 'hook',id::text,2,occurred_at,null,attempts,null,null,order_id,null,'hook' from hook_deliveries where tenant=${tenant} and status='dead'
   union all
   select 'job',job_key,1,created_at,null,generation,null,null,null,null,case when status='unknown' then 'unknown' else 'job' end from jobs where tenant=${tenant} and status in ('unknown','dead')`;
}

export function incidents(db: Db, tenant: string, { kind, page }: z.infer<typeof incidentQuery>) {
  return db.transaction(async (tx) => {
    const counts = await tx.execute(
      sql`select kind,count(*)::int as total from (${sources(tenant)}) s group by kind order by min(priority),kind`
    );
    const rows =
      await tx.execute(sql`select s.kind,s.ref,s.priority,s.opened,s.attempts,s.receipt,s.provider,s.reason,
       case when task.ref is not null then jsonb_build_object('type',task.reason,'responsible',task.responsible,'actionable',task.actionable,'counterpart',task.counterpart) end as routing,
       p.id as purchase,coalesce(s.sku,p.sku) as sku,coalesce(p.title,o.title) as title,coalesce(s.amount,p.price::text) as amount,h.generation,
       coalesce(a.revision,0) as revision,a.action,a.note,a.changed,a.owner from (
     select * from (${sources(tenant)}) i where ${kind ? sql`kind=${kind}` : sql`true`}
     order by priority,opened nulls last,kind,ref limit 21 offset ${(page - 1) * 20}
   ) s
   left join trade_tasks task on task.tenant=${tenant} and task.kind=s.kind and task.ref=s.ref
   left join checkout_payments x on s.kind='refund' and x.tenant=${tenant} and x.provider=s.provider and x.receipt_id=s.receipt and x.state='applied'
   left join checkouts c on (c.tenant,c.buyer,c.request_id)=(x.tenant,x.buyer,x.checkout_id)
   left join purchases p on p.tenant=${tenant} and p.id=coalesce(s.purchase,c.order_id,
     case when s.kind='job' and s.ref ~ '^(claimed|refunded|reserved):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       then split_part(s.ref,':',2)::uuid end)
   left join offers o on o.tenant=${tenant} and o.sku=coalesce(s.sku,p.sku)
   left join hook_deliveries h on h.tenant=${tenant} and h.id=case when s.kind='hook' then s.ref::uuid end
   left join lateral (
     select revision,action,note,d.created_at as changed,${masked} as owner from desk_actions d
     join accounts a on (a.tenant,a.buyer)=(d.tenant,d.actor)
     where d.tenant=${tenant} and d.kind=s.kind and d.ref=s.ref order by revision desc limit 1
   ) a on true order by s.priority,s.opened nulls last,s.kind,s.ref`);
    return { counts, items: rows.slice(0, 20), more: rows.length > 20 };
  }, read);
}

export const historyQuery = incidentInput.pick({ kind: true, ref: true }).extend({ page });
export async function incidentHistory(
  db: Db,
  tenant: string,
  { kind, ref, page }: z.infer<typeof historyQuery>
) {
  const rows =
    await db.execute(sql`select revision,action,note,d.created_at as changed,${masked} as owner from desk_actions d
   join accounts a on (a.tenant,a.buyer)=(d.tenant,d.actor)
   where d.tenant=${tenant} and d.kind=${kind} and d.ref=${ref}
   order by revision desc limit 21 offset ${(page - 1) * 20}`);
  return { items: rows.slice(0, 20), more: rows.length > 20 };
}

export async function act(db: Db, actor: Actor, input: z.infer<typeof incidentInput>) {
  const { tenant, buyer } = actor;
  const { kind, ref, action, note, revision } = input;
  const rows = await db.execute(sql`insert into desk_actions(tenant,kind,ref,revision,actor,action,note)
   select ${tenant},${kind},${ref},${revision + 1},${buyer},${action},${note}
   where ${revision}::integer=coalesce((select max(revision) from desk_actions where tenant=${tenant} and kind=${kind} and ref=${ref}),0)
   and exists(select 1 from (${sources(tenant)}) s where s.kind=${kind} and s.ref=${ref})
   on conflict do nothing returning revision`);
  if (!rows.length) throw new Conflict('STALE');
  return rows[0];
}

export async function customers(db: Db, tenant: string, { q, page }: z.infer<typeof peopleQuery>) {
  const rows = await db.execute(sql`
  select a.buyer,${masked} as customer,a.suspended,coalesce(n.tag,'') as tag
  from accounts a left join lateral (
   select tag from customer_notes where tenant=a.tenant and buyer=a.buyer order by revision desc limit 1
  ) n on true where a.tenant=${tenant} and a.role<>'admin'
    and (${q}::text='' or strpos(a.email,lower(${q}))>0 or a.buyer::text=lower(${q}) or strpos(lower(n.tag),lower(${q}))>0)
  order by a.email,a.buyer limit 21 offset ${(page - 1) * 20}`);
  return { items: rows.slice(0, 20), more: rows.length > 20 };
}

export async function annotate(db: Db, actor: Actor, id: string, input: z.infer<typeof noteInput>) {
  const { tenant, buyer } = actor;
  const { note, tag, revision } = input;
  const rows = await db.execute(sql`insert into customer_notes(tenant,buyer,revision,actor,tag,note)
  select ${tenant},${id},${revision + 1},${buyer},${tag},${note}
  where exists(select 1 from accounts where tenant=${tenant} and buyer=${id} and role<>'admin')
    and ${revision}::integer=coalesce((select max(revision) from customer_notes where tenant=${tenant} and buyer=${id}),0)
  on conflict do nothing returning revision`);
  if (!rows.length) throw new Conflict('STALE');
  return rows[0];
}

export function customerProfile(db: Db, tenant: string, id: string) {
  return db.transaction(async (tx) => {
    const [profile] = await tx.execute(sql`
    select a.buyer,${masked} as customer,a.suspended,
     coalesce((select cents from ledger_balances where tenant=a.tenant::text and account='wallet:'||a.buyer),0)::text as wallet,
     coalesce((select cents from ledger_balances where tenant=a.tenant::text and account='promo:'||a.buyer),0)::text as promo,
     (select count(*)::int from referrals where tenant=a.tenant and inviter=a.buyer) as referred,
     (select count(*)::int from seat_terms s where s.tenant=a.tenant and s.expires_at>now() and exists(
       select 1 from purchases p where (p.tenant,p.id)=(s.tenant,s.order_id) and p.buyer=a.buyer)
       and not exists(select 1 from order_reversals r where (r.tenant,r.order_id)=(s.tenant,s.order_id))) as active,
     coalesce(n.revision,0) as revision,coalesce(n.tag,'') as tag,coalesce(n.note,'') as note
    from accounts a left join lateral (
     select revision,tag,note from customer_notes where tenant=a.tenant and buyer=a.buyer order by revision desc limit 1
    ) n on true where a.tenant=${tenant} and a.buyer=${id} and a.role<>'admin'`);
    if (!profile) return null;
    // 购买时的成本和佣金快照独立聚合，避免一笔订单的多次售后与多层佣金相乘。
    const [summary] = await tx.execute(sql`
   with items as (
    select p.*,r.order_id is not null as reversed,p.state='claimed' and r.order_id is null as earned
     from purchases p left join order_reversals r on (r.tenant,r.order_id)=(p.tenant,p.id)
     where p.tenant=${tenant} and p.buyer=${id}
   ), paid as (select id from items), ${orderBook(tenant)}
   select count(*)::int as orders,count(*) filter(where p.reversed or p.state='refunded')::int as returns,
    coalesce(sum(b.sales-p.promo_cents) filter(where p.earned),0)::text as spent,
    coalesce(sum(b.sales-b.cost-b.commission-b.incentives-b.compensation-b.replacements-ch.net_fee),0)::text as contribution
   from items p left join book b on b.id=p.id join order_charges ch on ch.tenant=p.tenant and ch.id=p.id`);
    const orders =
      await tx.execute(sql`select p.id,p.title,p.price::text,case when r.order_id is not null then 'revoked' else p.state end as state,
     p.created_at as created,(select action from support_events where tenant=p.tenant and order_id=p.id order by revision desc limit 1) as support
    from purchases p left join order_reversals r on (r.tenant,r.order_id)=(p.tenant,p.id)
    where p.tenant=${tenant} and p.buyer=${id} order by p.created_at desc,p.id desc limit 20`);
    return { profile, summary, orders };
  }, read);
}

export function orderFunds(db: Db, tenant: string, id: string) {
  return db.transaction(async (tx) => {
    const [order] =
      await tx.execute(sql`select p.id,p.title,p.buyer,p.price::text,p.cost::text,p.discount::text,p.promo_cents::text as promo,p.estimated_fee::text as estimate,ch.net_fee::text as fee,
    (select sum(fee_share(cents,x.total,x.cumulative,x.cents))::text from processing_fees where tenant=p.tenant and channel=x.provider and topup=x.receipt_id) as processing,
    h.collector_name as collector,h.cart_head as cart,x.total::text as "channelTotal",
    case when r.order_id is not null then 'revoked' else p.state end as state,p.created_at as created,
    coalesce(x.cents,0)::text as external,(p.price-p.promo_cents-coalesce(x.cents,0))::text as wallet,
    x.provider,x.receipt_id as receipt,coalesce(sr.state,cr.state,ur.state,f.destination,case when f.payment is not null then 'waiting' end) as "returnState"
   from purchases p left join order_reversals r on (r.tenant,r.order_id)=(p.tenant,p.id)
   join order_charges ch on ch.tenant=p.tenant and ch.id=p.id
   left join checkouts h on (h.tenant,h.buyer,h.order_id)=(p.tenant,p.buyer,p.id)
   left join payment_parts x on (x.tenant,x.buyer,x.checkout_id)=(h.tenant,h.buyer,h.request_id) and x.state='applied'
   left join checkout_refunds f on (f.tenant,f.buyer,f.payment)=(x.tenant,x.buyer,x.request_id)
   left join stripe_returns sr on (sr.tenant,sr.topup)=(x.tenant,x.receipt_id) and x.provider='stripe'
   left join channel_returns cr on (cr.tenant,cr.topup,cr.provider)=(x.tenant,x.receipt_id,x.provider)
   left join usdt_returns ur on (ur.tenant,ur.topup)=(x.tenant,x.receipt_id) and x.provider='usdt'
   where p.tenant=${tenant} and p.id=${id}`);
    if (!order) return null;
    // 凭证通过订单精确匹配。不把钱包历史充值、无订单关联的采购或其他客户的分佣算作该单收入。
    const entries = await tx.execute(sql`with refs as (
   select name||':'||${id}::text as event from (values ('reserve'),('promo_spend'),('refund'),('promo_refund'),('restock'),
    ('sale'),('cost'),('reversal'),('promo_reverse'),('promo_reward'),('promo_revoke'),('service_credit')) n(name)
   union all select action||':'||account||':'||p.buyer||':'||p.request_id from purchases p
   cross join (values ('checkout_hold'),('checkout_release')) a(action) cross join (values ('wallet'),('promo')) b(account)
   where p.tenant=${tenant} and p.id=${id}
   union all select name||':'||id from partial_refunds cross join (values ('partial_hold'),('partial_release'),('partial_paid'),('partial_wallet'),('partial_channel')) n(name) where tenant=${tenant} and order_id=${id}
   union all select event from incentive_returns where tenant=${tenant} and order_id=${id}
   union all select rebate from order_rebates where tenant=${tenant} and id=${id}
   union all select 'processing:'||channel||':'||reference from processing_fees where tenant=${tenant} and channel=${order.provider} and topup=${order.receipt}
   union all select name||':'||payment from checkout_refunds cross join (values ('route_hold'),('route_release')) n(name)
     where tenant=${tenant} and provider=${order.provider} and receipt_id=${order.receipt}
   union all select name||':'||purchase||':'||beneficiary from commission_plan cross join (values ('commission'),('clawback')) n(name)
    where tenant=${tenant} and purchase=${id}
   union all select 'warranty:'||order_id||':'||revision from support_events where tenant=${tenant} and order_id=${id} and action='replace'
   union all select 'offset:'||id from commission_offsets where tenant=${tenant} and order_id=${id}
   union all select name||':'||${order.receipt}::text from (values
     (case when ${order.provider}::text='stripe' then 'topup' else ${order.provider}::text end),
     (case when ${order.provider}::text='stripe' then 'return_hold' else ${order.provider}::text||'_hold' end),
     (case when ${order.provider}::text='stripe' then 'return_paid' else ${order.provider}::text||'_paid' end),
     (case when ${order.provider}::text='stripe' then 'return_release' else ${order.provider}::text||'_release' end)
   ) n(name) where ${order.receipt}::text is not null
  ), book as (
   select event,split_part(debit,':',1) as debit,split_part(credit,':',1) as credit,cents,posted_at
   from refs join ledger_entries using(event) where tenant=${tenant}
  )
  select event,debit,credit,cents::text,posted_at as at,
   (sum(case when credit in ('sales','promo_expense','commission','cost_of_sales') then cents when debit in
   ('sales','commission','promo_expense','cost_of_sales','warranty_cost','service_cost') then -cents else 0 end)
   over()-${order.fee}::numeric-coalesce(${order.processing}::numeric,0))::text as contribution from book order by posted_at desc,event limit 100`);
    return { order, entries };
  }, read);
}
