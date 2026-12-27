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
