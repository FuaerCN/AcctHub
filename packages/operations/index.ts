import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { type Actor, Conflict, finish } from '../store/index.ts';

type Db = PostgresJsDatabase;
export const filters = z.strictObject({
  q: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .refine((v) => !v.includes('\0'))
    .default(''),
  state: z.enum(['all', 'forming', 'reserved', 'claimed', 'refunded', 'revoked']).default('all'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
});
export const refundInput = z.strictObject({
  reason: z
    .string()
    .trim()
    .min(1)
    .max(300)
    .refine((v) => !v.includes('\0')),
});
const state = sql`case when r.order_id is not null then 'revoked'
 when p.state='reserved' and g.state='open' then 'forming' else p.state end`;
const joins = sql`from purchases p join accounts a on (a.tenant,a.buyer)=(p.tenant,p.buyer)
 left join group_sales g on (g.tenant,g.id)=(p.tenant,p.group_id)
 left join order_reversals r on (r.tenant,r.order_id)=(p.tenant,p.id)`;
const summary = sql`p.id,p.title,p.price::text,p.kind,p.created_at as created,${state} as state,
 left(a.email,1)||'***@'||split_part(a.email,'@',2) as customer,
 case when p.group_id is not null then 'group' when p.bundle_id is not null then 'bundle'
 else p.channel end as channel`;
export function distribution(db: Db, tenant: string) {
  return db.execute(sql`
 with money as (
  select c.beneficiary, sum(p.price) as revenue,sum(c.cents) as commission
  from commission_plan c join purchases p on p.tenant=c.tenant and p.id=c.purchase
  where c.tenant=${tenant} and p.state='claimed'
  and not exists(select from order_reversals r where r.tenant=c.tenant and r.order_id=c.purchase)
  group by c.beneficiary
 )
 select a.buyer,a.email,a.suspended,coalesce(c.extra_levels,0) as "extraLevels",coalesce(c.shop_limit,1) as "shopLimit",(select count(*)::int from branches b where b.parent=a.tenant and b.agent=a.buyer) as "shopsUsed", c.allow_private as "allowPrivate", c.allow_payment as "allowPayment", greatest(1,c.level,(select max(level) from tier_upgrades where tenant=a.tenant and buyer=a.buyer)) as level,coalesce(a.display_name,split_part(a.email,'@',1)) as name,
  coalesce(r.bps,0) as bps,coalesce(m.revenue,0)::text as revenue,coalesce(m.commission,0)::text as commission,
  (select coalesce(sum(cents),0)::text from ledger_entries where tenant=a.tenant::text and credit='wallet:'||a.buyer and split_part(event,':',1) in ('topup','voucher','alipay','epay','usdt')) as recharged
 from accounts a left join branch_controls c on (c.tenant,c.buyer)=(a.tenant,a.buyer) left join money m on a.buyer=m.beneficiary
 left join agent_relations r on a.tenant=r.tenant and a.buyer=r.buyer
 where a.tenant=${tenant} and a.role='agent' order by a.email`);
}
export const saleFilters = filters.extend({
  state: z.enum(['all', 'forming', 'reserved', 'claimed', 'refunded', 'revoked', 'review']).default('all'),
  provider: z.enum(['all', 'balance', 'stripe', 'alipay', 'epay', 'usdt']).default('all'),
  size: z.coerce.number().int().min(1).max(100).default(50),
});
// 独立分页投影。列表与计数取同一快照，禁止向订单列表下发卡密和完整邮箱。
export async function sales(db: Db, tenant: string, input: z.infer<typeof saleFilters>) {
  const { q, state: status, provider, page, size } = input;
  const match = !q
    ? sql`true`
    : z.uuid().safeParse(q).success
      ? sql`p.id=${q}`
      : sql`strpos(a.email,${q})>0 or starts_with(p.id::text,${q}) or strpos(lower(p.title),${q})>0`;
  const phase = sql`case when p.state='reserved' and exists(select 1 from fulfillment_reviews f left join fulfillment_approvals x using(tenant,order_id)
 where f.tenant=p.tenant and f.order_id=p.id and x.order_id is null) then 'review' else ${state} end`;
  const method = sql`coalesce((select provider from payment_parts where tenant=p.tenant and buyer=p.buyer and checkout_id=p.request_id and state='applied'),'balance')`;
  const scope = sql`${joins} where p.tenant=${tenant} and (${match}) and ${status === 'all' ? sql`true` : sql`${phase}=${status}`} and ${provider === 'all' ? sql`true` : sql`${method}=${provider}`}`;
  return db.transaction(
    async (tx) => {
      const [count] = await tx.execute(sql`select count(*)::int as total ${scope}`);
      const items =
        await tx.execute(sql`select ${summary},p.sku,p.coupon,p.discount::text,p.promo_cents::text as promo,p.warranty_days as days,
 ${phase} as phase,${method} as provider,
 (select coalesce(sum(cents),0)::text from commission_plan where tenant=p.tenant and purchase=p.id) as commission
 ${scope} order by p.created_at desc,p.id desc limit ${size} offset ${(page - 1) * size}`);
      return { total: count.total, items, page, size };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
export async function search(db: Db, tenant: string, { q, state: filter, page }: z.infer<typeof filters>) {
  const match = !q
    ? sql`true`
    : z.uuid().safeParse(q).success
      ? sql`p.id=${q}`
      : sql`strpos(a.email,${q})>0 or starts_with(p.id::text,${q})`;
  const rows = await db.execute(sql`select ${summary} ${joins} where p.tenant=${tenant} and (${match})
 and ${filter === 'all' ? sql`true` : sql`${state}=${filter}`}
 order by p.created_at desc,p.id desc limit 21 offset ${(page - 1) * 20}`);
  return { items: rows.slice(0, 20), more: rows.length > 20 };
}
export async function detail(db: Db, tenant: string, id: string) {
  const [row] = await db.execute(sql`select ${summary},p.sku,p.finished_at as finished,p.discount::text,
 p.state='reserved' and p.group_id is null and p.bundle_id is null and p.channel='store' as refundable,
 r.created_at as revoked,o.created_at as "adminRefund",
 p.instant,p.warranty_days as days,p.asset_revision as "assetVersion",p.price_kind as "priceKind",p.request_id as "checkoutId",
 (select s.agreement from supply_steps s where (s.tenant,s.buyer,s.request_id,s.retailer)=(p.tenant,p.buyer,p.request_id,p.tenant) order by hop limit 1) as agreement,
 (select s.batch_id from stock_cards s where s.tenant=p.tenant and s.sku=p.sku and s.order_id=p.id limit 1) as batch,
 (select coalesce(sum(cents),0)::text from commission_plan where tenant=p.tenant and purchase=p.id) as commission,
 (select action from support_events where tenant=p.tenant and order_id=p.id order by revision desc limit 1) as support,
 (select count(*)::int from support_events where tenant=p.tenant and order_id=p.id and action='replace') as replacements,
 case when p.state='claimed' and p.warranty_days>0 then p.finished_at + p.warranty_days*interval '24 hours' end as warranty
 ${joins}
 left join operator_refunds o on (o.tenant,o.order_id)=(p.tenant,p.id)
 where p.tenant=${tenant} and p.id=${id}`);
  return row;
}
export async function refund(db: Db, actor: Actor, id: string, reason: string) {
  if (actor.role !== 'admin') throw new Conflict('FORBIDDEN');
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    // 与领取、自助退款共用订单行锁。重复提交仅允许同一管理员、同一理由的已完成操作。
    const [order] = await tx.execute<{ buyer: string; state: string; eligible: boolean }>(sql`
 select buyer,state,group_id is null and bundle_id is null and channel='store' as eligible
 from purchases where tenant=${tenant} and id=${id} for update`);
    if (!order) return null;
    if (order.state === 'refunded') {
      const [prior] = await tx.execute(
        sql`select 1 from operator_refunds where tenant=${tenant} and order_id=${id} and actor=${buyer} and reason=${reason}`
      );
      if (prior) return { ok: true };
    }
    if (!order.eligible || order.state !== 'reserved') throw new Conflict('ORDER_FINAL');
    const result = await finish(tx, { tenant, buyer: order.buyer }, id, 'refunded');
    if (!result) throw new Conflict('ORDER_FINAL');
    await tx.execute(
      sql`insert into operator_refunds(tenant,order_id,actor,reason) values(${tenant},${id},${buyer},${reason})`
    );
    return { ok: true };
  });
}
