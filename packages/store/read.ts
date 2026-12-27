import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Actor, Purchase } from './index.ts';
export async function snapshot(db: PostgresJsDatabase, { tenant, buyer }: Actor) {
  return await db.transaction(
    async (tx) => {
      const [wallet] = await tx.execute<{ amount: string }>(
        sql`select cents::text as amount from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}`
      );
      const offers = await tx.execute<{ sku: string; title: string; price: string; available: number }>(
        sql`select sku,kind,title,price::text,category,description,translations,available from offers where published and not restricted and tenant=${tenant} order by title,sku`
      );
      const orders = await tx.execute<Purchase>(
        sql`select id,sku,kind,title,price::text,group_id,case when state='reserved' and exists(select 1 from group_sales g where g.tenant=purchases.tenant and g.id=purchases.group_id and g.state='open') then 'forming' when exists(select 1 from order_reversals r where r.tenant=purchases.tenant and r.order_id=purchases.id) then 'revoked' else state end as state from purchases where channel='store' and tenant=${tenant} and buyer=${buyer} order by (state='reserved') desc,created_at desc,id desc limit 100`
      );
      return { balance: wallet?.amount ?? '0', offers, orders };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
