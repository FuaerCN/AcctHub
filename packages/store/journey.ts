import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { Actor } from './index.ts';
import { orderFields } from './promotions.ts';

// p 已由订单或售后入口按租户和身份过滤。只读成交版本，不返回凭据、设备或购买答案。
export const deliveryFacts = sql`jsonb_build_object(
 'copy',p.delivery_copy,'revision',p.asset_revision,'warranty',p.warranty_days,
 'days',coalesce(nullif(p.seat_days,0),(select days from asset_rules where tenant=p.tenant and sku=p.sku and revision=p.asset_revision),0),
 'filename',(select filename from asset_rules where tenant=p.tenant and sku=p.sku and revision=p.asset_revision),
 'deadline',case when p.state='claimed' and p.warranty_days>0 then p.finished_at+p.warranty_days*interval '24 hours' end,
 'batch',(select batch_id from stock_cards where tenant=p.tenant and sku=p.sku and order_id=p.id limit 1),
 'previous',coalesce((select jsonb_agg(batch_id order by corrupted_at,id) from stock_cards
 where tenant=p.tenant and sku=p.sku and original_order_id=p.id and batch_id is not null),'[]'::jsonb))`;

export async function orderDetail(db: Db, { tenant, buyer }: Actor, id: string) {
  const [row] = await db.execute(sql`select ${orderFields},request_id as "requestId",
 (select ${deliveryFacts} from purchases p where p.tenant=purchases.tenant and p.id=purchases.id) as delivery,
 (select jsonb_build_object('at',created_at,'action',action,'staff',staff,'category',category)
 from support_events where tenant=purchases.tenant and order_id=purchases.id order by revision desc limit 1) as service,
 (select cents::text from support_credits where tenant=purchases.tenant and order_id=purchases.id) as compensation
 from purchases where tenant=${tenant} and buyer=${buyer} and channel='store' and id=${id}`);
  return row ?? null;
}

export async function paymentResults(db: Db, { tenant, buyer }: Actor, page: number, id?: string) {
  const rows =
    await db.execute(sql`select c.request_id as id,c.title,c.price::text,c.promo_cents::text as promo,c.created_at as created,c.order_id as "orderId",
 case when c.state='pending' and c.expires_at<=clock_timestamp() then 'expired' else c.state end as state,
 coalesce((select jsonb_agg(jsonb_build_object('provider',p.provider,'method',p.method,'state',p.state,'cents',p.cents::text,'at',p.received_at,'id',p.request_id)
 order by p.created_at desc,p.request_id) from checkout_payments p
 where p.tenant=c.tenant and p.buyer=c.buyer and p.checkout_id=c.request_id),'[]'::jsonb) as payments
 from checkouts c where c.tenant=${tenant} and c.buyer=${buyer} ${id ? sql`and c.request_id=${id}` : sql``}
 order by c.created_at desc,c.request_id desc limit 11 offset ${page * 10}`);
  return { items: rows.slice(0, 10), more: rows.length > 10 };
}
