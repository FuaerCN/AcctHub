import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Actor } from './index.ts';
export async function guestOrders(db: Db, { tenant, buyer }: Actor) {
  const [receipt] = await db.execute(
    sql`select r.email,r.sku,t.slug,r.request_id as "requestId" from guest_receipts r join tenants t using(tenant) where r.tenant=${tenant} and r.buyer=${buyer}`
  );
  const orders = await db.execute(
    sql`select id,title,kind,state,price::text as cents,request_id as "requestId" from purchases where tenant=${tenant} and buyer=${buyer}`
  );
  return { ...receipt, orders };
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
