import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { currentCheckout } from './checkout.ts';

import type { Actor, Purchase } from './index.ts';
import { orderFields } from './promotions.ts';
export async function snapshot(db: PostgresJsDatabase, { tenant, buyer }: Actor) {
  return await db.transaction(
    async (tx) => {
      const [wallet] = await tx.execute<{ amount: string }>(
        sql`select cents::text as amount from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}`
      );
      const offers = await tx.execute<{ sku: string; title: string; price: string; available: number }>(
        sql`select sku,kind,title,coalesce((select jsonb_array_length(f.fields)>0 from purchase_forms f where f.tenant=offers.tenant and f.sku=offers.sku order by f.revision desc limit 1),false) as "hasForm",retail_price(tenant,${buyer},price,cost,member_bps)::text as price,price::text as retail,category,tags,description,translations,family,variant,featured,priority,instant,warranty_days as "warrantyDays",service_days as "serviceDays",available from offers where published and price>=cost and not restricted and tenant=${tenant} order by featured desc,priority,title,sku`
      );
      const orders = await tx.execute<Purchase>(
        sql`select ${orderFields} from purchases where channel='store' and tenant=${tenant} and buyer=${buyer} order by (state='reserved') desc,created_at desc,id desc limit 100`
      );
      return {
        checkout: await currentCheckout(tx, { tenant, buyer }),
        balance: wallet?.amount ?? '0',
        offers,
        orders,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
