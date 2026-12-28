import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Actor } from './index.ts';
import { orderFields } from './promotions.ts';
export async function guestOrders(db: Db, { tenant, buyer }: Actor) {
  const [receipt] = await db.execute(
    sql`select r.email,r.sku,t.slug,r.request_id as "requestId" from guest_receipts r join tenants t using(tenant) where r.tenant=${tenant} and r.buyer=${buyer}`
  );
  return { ...receipt, ...(await guestDetails(db, { tenant, buyer })) };
}
// 使用会员订单相同的审核、撤销及支付状态，仅返回购买者查单所需字段。
export async function guestDetails(db: Db, { tenant, buyer }: Pick<Actor, 'tenant' | 'buyer'>) {
  const [checkout] = await db.execute<{ requestId: string; title: string; cents: string; state: string }>(sql`
select request_id as "requestId",title,price::text as cents,
case when exists(select 1 from checkout_payments cp where cp.tenant=c.tenant and cp.buyer=c.buyer and cp.checkout_id=c.request_id and cp.state='unallocated') then 'unallocated'
when state='pending' and expires_at<=clock_timestamp() then 'expired' else state end as state
from checkouts c where tenant=${tenant} and buyer=${buyer} order by expires_at desc limit 1`);
  const orders = await db.execute(sql`select id,title,kind,state,price as cents,"reviewPending" from
(select ${orderFields} from purchases where tenant=${tenant} and buyer=${buyer} and channel='store') o`);
  return { checkout: checkout ?? null, orders };
}
export async function guestTender(
  db: Db,
  { tenant, buyer }: Actor,
  path: string,
  cmd: { requestId: string; cents: string; network?: string; channel?: string }
) {
  const provider = path === 'topups' ? 'stripe' : path === 'usdt/quote' ? 'usdt' : path;
  const method = cmd.network ?? cmd.channel ?? '';
  const [row] =
    await db.execute(sql`select 1 from checkout_payments p join checkouts c on (c.tenant,c.buyer,c.request_id)=(p.tenant,p.buyer,p.checkout_id)
 where p.tenant=${tenant} and p.buyer=${buyer} and p.request_id=${cmd.requestId} and p.cents::text=${cmd.cents}
 and p.provider=${provider} and p.method=${method} and p.state='pending' and c.state='pending' and c.expires_at>clock_timestamp()`);
  return !!row;
}
