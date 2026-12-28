import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { reverse } from '../finance/reversals.ts';
import { post } from '../ledger/index.ts';
import { deliveryFacts } from '../store/journey.ts';

type Db = PostgresJsDatabase;
type Principal = { tenant: string; buyer: string; role?: string; duty?: string | null };
export type Action = {
  orderId: string;
  revision: number;
  action: 'message' | 'close' | 'replace';
  body: string;
  category?: string;
  decision?: 'refund' | 'credit';
  creditCents?: string;
};
export class SupportError extends Error {}

// 质保按首次报障时间判定，避免管理员处理延迟损害用户权益。
export async function threads(db: Db, { tenant, buyer, role, duty }: Principal, page = 0, orderId?: string) {
  return db.execute(sql`
 SELECT p.id,p.title,p.kind,${deliveryFacts} as delivery,(p.price-p.promo_cents)::text as paid, (select cents::text from support_credits where tenant=p.tenant and order_id=p.id) as compensation,p.buyer=${buyer} AS own,
 EXISTS(SELECT 1 FROM order_reversals r WHERE r.tenant=p.tenant AND r.order_id=p.id) AS reversed,
 p.finished_at + p.warranty_days * interval '24 hours' AS deadline,
 p.warranty_days>0 AND coalesce(e.opened_at,statement_timestamp()) < p.finished_at + p.warranty_days * interval '24 hours' AS covered,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('category',category,'body',body,'action',action,'at',created_at,'staff',staff,'revision',revision)
   ORDER BY revision) FROM support_events WHERE tenant=p.tenant AND order_id=p.id),'[]'::jsonb) AS messages
 FROM purchases p
 LEFT JOIN LATERAL (
 SELECT CASE WHEN action='message' THEN opened_at END AS opened_at,created_at AS recent
 FROM support_events WHERE tenant=p.tenant AND order_id=p.id
 ORDER BY revision DESC LIMIT 1
 ) e ON true
 WHERE p.tenant=${tenant} AND p.state='claimed' ${orderId ? sql`and p.id=${orderId}` : sql``}
 AND (p.buyer=${buyer} OR (${role === 'admin' || duty === 'support'} AND e.recent IS NOT NULL))
 ORDER BY e.recent DESC NULLS LAST,p.finished_at DESC,p.id LIMIT 21 OFFSET ${page * 20}`);
}

async function exchange(
  tx: Db,
  tenant: string,
  id: string,
  sku: string,
  revision: number,
  upstreamRequest?: string
) {
  const [item] = await tx.execute<{ cost: string }>(sql`
 UPDATE offers SET available=available-1,version=version+1
 WHERE tenant=${tenant} AND sku=${sku} AND kind='card' AND available>0 RETURNING cost::text`);
  if (!item) throw new SupportError('SOLD_OUT');
  const [old] = await tx.execute<{ id: string }>(sql`
 UPDATE stock_cards SET corrupted_at=clock_timestamp(),original_order_id=order_id,order_id=NULL
 WHERE tenant=${tenant} AND sku=${sku} AND order_id=${id} RETURNING id::text`);
  if (!old) throw new SupportError('CONFLICT');
  const [fresh] = await tx.execute<{ id: string }>(sql`
 UPDATE stock_cards SET order_id=${id} WHERE id=(
 SELECT c.id FROM sellable_cards c JOIN stock_cards s ON s.tenant=c.tenant AND s.sku=c.sku AND s.id=c.id
 LEFT JOIN inventory_batches b ON b.tenant=s.tenant AND b.sku=s.sku AND b.id=s.batch_id
 WHERE c.tenant=${tenant} AND c.sku=${sku} AND (${upstreamRequest ?? null}::uuid IS NULL OR b.upstream_request=${upstreamRequest ?? null})
 ORDER BY c.expires_at NULLS LAST,c.id LIMIT 1) RETURNING id::text`);
  if (!fresh) throw new SupportError('SOLD_OUT');
  if (BigInt(item.cost) > 0n)
    await post(tx, tenant, `warranty:${id}:${revision}`, 'warranty_cost', 'inventory', BigInt(item.cost));
  return { old: old.id, fresh: fresh.id, cost: item.cost };
}

export async function submit(
  db: Db,
  { tenant, buyer, role, duty }: Principal,
  { orderId: id, revision, action, body, category, decision, creditCents }: Action,
  subject?: string,
  upstreamRequest?: string
) {
  return db.transaction(async (tx) => {
    const [order] = await tx.execute<{ buyer: string; sku: string; kind: string; paid: string }>(sql`
   SELECT buyer,sku,kind,(price-promo_cents)::text as paid FROM purchases WHERE tenant=${tenant} AND id=${id} AND state='claimed'
    AND (buyer=${buyer} OR ${role === 'admin' || duty === 'support'}) FOR UPDATE`);
    if (!order) throw new SupportError('NOT_FOUND');
    const reversed = await tx.execute(
      sql`SELECT 1 FROM order_reversals WHERE tenant=${tenant} AND order_id=${id}`
    );
    if (reversed.length) throw new SupportError('CONFLICT');
    if (
      decision &&
      (
        await tx.execute(
          sql`select from partial_refunds where tenant=${tenant} and order_id=${id} and state<>'failed'`
        )
      ).length
    )
      throw new SupportError('CONFLICT');
    const staff = order.buyer !== buyer;
    const [prev] = await tx.execute<{
      revision: number;
      action: string;
      covered: boolean;
      category: string;
    }>(sql`
    SELECT revision,action,category,p.warranty_days>0 AND opened_at<p.finished_at+p.warranty_days*interval '24 hours' AS covered
    FROM support_events e JOIN purchases p ON e.tenant=p.tenant AND e.order_id=p.id
    WHERE e.tenant=${tenant} AND e.order_id=${id} ORDER BY revision DESC LIMIT 1`);
    if ((prev?.revision ?? 0) !== revision) throw new SupportError('CONFLICT');
    const open = prev?.action === 'message';
    if (!open && (staff || action !== 'message')) throw new SupportError('CONFLICT');
    if (action === 'replace' && (!staff || order.kind !== 'card' || !prev?.covered))
      throw new SupportError('FORBIDDEN');
    if (decision && (!staff || role !== 'admin' || action !== 'close' || !body.trim() || body.length > 500))
      throw new SupportError('FORBIDDEN');
    if (
      decision === 'credit' &&
      (!creditCents || !/^[1-9]\d{0,14}$/.test(creditCents) || BigInt(creditCents) >= BigInt(order.paid))
    )
      throw new SupportError('CONFLICT');
    let ticketId: number | undefined;
    if (!prev) {
      const [ticket] = await tx.execute<{ id: number }>(sql`
      INSERT INTO support_tickets(tenant,buyer,order_id,subject,topic)
      SELECT tenant,buyer,id,coalesce(${subject ?? null},left(nullif(btrim(title),''),200),id::text),'after_sale'
      FROM purchases WHERE tenant=${tenant} AND id=${id} RETURNING id`);
      ticketId = ticket.id;
    }
    const cards =
      action === 'replace' ? await exchange(tx, tenant, id, order.sku, revision + 1, upstreamRequest) : null;
    await tx.execute(sql`
    INSERT INTO support_events(tenant,order_id,revision,actor,staff,action,body,opened_at,old_card,new_card,replacement_cost,category)
    VALUES (${tenant},${id},${revision + 1},${buyer},${staff},${action},${body},
    CASE WHEN ${open} THEN (SELECT opened_at FROM support_events WHERE tenant=${tenant} AND order_id=${id} AND revision=${revision})
    ELSE clock_timestamp() END,${cards?.old ?? null},${cards?.fresh ?? null},${cards?.cost ?? null},${open ? prev.category : (category ?? 'other')})`);
    if (decision === 'refund' && !(await reverse(tx, { tenant, buyer }, id, body)))
      throw new SupportError('CONFLICT');
    if (decision === 'credit' && creditCents) {
      const credits = await tx.execute(
        sql`insert into support_credits(tenant,order_id,revision,actor,cents) values(${tenant},${id},${revision + 1},${buyer},${creditCents}) on conflict do nothing returning order_id`
      );
      if (!credits.length) throw new SupportError('CONFLICT');
      await post(
        tx,
        tenant,
        `service_credit:${id}`,
        'service_cost',
        `wallet:${order.buyer}`,
        BigInt(creditCents)
      );
    }
    return ticketId;
  });
}

export async function ticketOrder(db: Db, tenant: string, id: number) {
  const [row] = await db.execute<{
    sku: string;
    cost: string;
    profit: string;
    open: boolean;
  }>(sql`select p.sku,p.cost::text,(p.price-p.cost
 - coalesce((select sum(s.replacement_cost) from support_events s where s.tenant=p.tenant and s.order_id=p.id),0)
 - coalesce((select sum(r.cents) from partial_refunds r where r.tenant=p.tenant and r.order_id=p.id and r.state='succeeded'),0)
 - coalesce((select sum(c.cents) from support_credits c where c.tenant=p.tenant and c.order_id=p.id),0))::text as profit,(e.action='message' and e.opened_at<p.finished_at+p.warranty_days*interval '24 hours') as open
 from support_tickets t join purchases p on p.tenant=t.tenant and t.order_id=p.id
 join lateral(select action,opened_at from support_events where tenant=t.tenant and order_id=t.order_id order by revision desc limit 1)e on true
 where t.tenant=${tenant} and t.id=${id} and t.topic='after_sale' and p.kind='card' and p.state='claimed'
 and not exists(select from order_reversals r where r.tenant=p.tenant and r.order_id=p.id)`);
  return row;
}
