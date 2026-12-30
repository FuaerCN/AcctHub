import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { currentCheckout } from './checkout.ts';

import type { Actor, Purchase } from './index.ts';
import { orderFields } from './promotions.ts';
export async function snapshot(db: PostgresJsDatabase, { tenant, buyer }: Actor) {
  return await db.transaction(
    async (tx) => {
      const [wallet] = await tx.execute<{
        promo: string;
        amount: string;
        due: number;
        selections: { sku: string; kind: 'card'; title: string; price: string; available: number }[];
      }>(
        sql`select coalesce((select cents::text from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}), '0') as amount,
          greatest(0,(select cents from ledger_balances where tenant=${tenant} and account=${`promo:${buyer}`}))::text as promo,
          coalesce((select jsonb_agg(jsonb_build_object('sku',o.sku,'kind','card','title',o.title,'price',o.price::text,
            'available',(select count(*) from (select 1 from sellable_cards c where c.tenant=o.tenant and c.sku=o.sku limit 100) stock))
            order by r.created_at desc,r.id)
            from pricing_rules r join offers o using(tenant,sku)
            where r.tenant=${tenant} and r.retired_at is null and r.mode='pick' and o.published and o.restricted and o.price>=o.cost),'[]'::jsonb) as selections,
          (select count(*)::int from seat_terms s join purchases p on p.tenant=s.tenant and p.id=s.order_id
            where s.tenant=${tenant} and p.buyer=${buyer} and p.channel='store' and p.state='claimed'
            and s.expires_at>now() and s.expires_at<=now()+interval '7 days'
            and not exists(select 1 from order_reversals r where r.tenant=s.tenant and r.order_id=s.order_id)) as due`
      );
      const offers = await tx.execute<{ sku: string; title: string; price: string; available: number }>(
        sql`select sku,kind,title,collection_target(tenant,sku,retail_price(tenant,${buyer},price,cost,member_bps)) as collector,coalesce((select jsonb_array_length(f.fields)>0 from purchase_forms f where f.tenant=offers.tenant and f.sku=offers.sku order by f.revision desc limit 1),false) as "hasForm",retail_price(tenant,${buyer},price,cost,member_bps)::text as price,price::text as retail,category,tags,description,cover,translations,family,variant,featured,priority,instant,warranty_days as "warrantyDays",service_days as "serviceDays",saleable_stock(tenant,sku) as available from offers where published and price>=cost and not restricted and tenant=${tenant} order by featured desc,priority,title,sku`
      );
      const orders = await tx.execute<Purchase>(
        sql`select ${orderFields} from purchases where channel='store' and tenant=${tenant} and buyer=${buyer} order by (state='reserved') desc,created_at desc,id desc limit 100`
      );
      return {
        checkout: await currentCheckout(tx, { tenant, buyer }),
        balance: wallet.amount,
        promoBalance: wallet.promo,
        selections: wallet.selections,
        due: wallet.due,
        offers,
        orders,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
