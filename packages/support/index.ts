import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { post } from '../ledger/index.ts';

type Db = PostgresJsDatabase;
type Principal = { tenant: string; buyer: string; role?: string };
export type Action = {
  orderId: string;
  revision: number;
  action: 'message' | 'close' | 'replace';
  body: string;
};
export class SupportError extends Error {}

// 质保按首次报障时间判定，避免管理员处理延迟损害用户权益。
export async function threads(db: Db, { tenant, buyer, role }: Principal, page = 0) {
  return db.execute(sql`
 SELECT p.id,p.title,p.kind,p.buyer=${buyer} AS own,
 EXISTS(SELECT 1 FROM order_reversals r WHERE r.tenant=p.tenant AND r.order_id=p.id) AS reversed,
 p.finished_at + p.warranty_days * interval '24 hours' AS deadline,
 p.warranty_days>0 AND coalesce(e.opened_at,statement_timestamp()) < p.finished_at + p.warranty_days * interval '24 hours' AS covered,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('body',body,'action',action,'at',created_at,'staff',staff,'revision',revision)
   ORDER BY revision) FROM support_events WHERE tenant=p.tenant AND order_id=p.id),'[]'::jsonb) AS messages
 FROM purchases p
 LEFT JOIN LATERAL (
 SELECT CASE WHEN action='message' THEN opened_at END AS opened_at,created_at AS recent
 FROM support_events WHERE tenant=p.tenant AND order_id=p.id
 ORDER BY revision DESC LIMIT 1
 ) e ON true
 WHERE p.tenant=${tenant} AND p.state='claimed'
 AND (p.buyer=${buyer} OR (${role === 'admin'} AND e.recent IS NOT NULL))
 ORDER BY e.recent DESC NULLS LAST,p.finished_at DESC,p.id LIMIT 21 OFFSET ${page * 20}`);
}

async function exchange(tx: Db, tenant: string, id: string, sku: string, revision: number) {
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
 SELECT id FROM stock_cards WHERE tenant=${tenant} AND sku=${sku} AND order_id IS NULL AND corrupted_at IS NULL
 ORDER BY id LIMIT 1 FOR UPDATE) RETURNING id::text`);
  if (!fresh) throw new SupportError('SOLD_OUT');
  if (BigInt(item.cost) > 0n)
    await post(tx, tenant, `warranty:${id}:${revision}`, 'warranty_cost', 'inventory', BigInt(item.cost));
  return { old: old.id, fresh: fresh.id, cost: item.cost };
}

export async function submit(
  db: Db,
  { tenant, buyer, role }: Principal,
  { orderId: id, revision, action, body }: Action
) {
  return db.transaction(async (tx) => {
    const [order] = await tx.execute<{ buyer: string; sku: string; kind: string }>(sql`
   SELECT buyer,sku,kind FROM purchases WHERE tenant=${tenant} AND id=${id} AND state='claimed'
    AND (buyer=${buyer} OR ${role === 'admin'}) FOR UPDATE`);
    if (!order) throw new SupportError('NOT_FOUND');
    const reversed = await tx.execute(
      sql`SELECT 1 FROM order_reversals WHERE tenant=${tenant} AND order_id=${id}`
    );
    if (reversed.length) throw new SupportError('CONFLICT');
    const staff = order.buyer !== buyer;
    const [prev] = await tx.execute<{ revision: number; action: string; covered: boolean }>(sql`
    SELECT revision,action,p.warranty_days>0 AND opened_at<p.finished_at+p.warranty_days*interval '24 hours' AS covered
    FROM support_events e JOIN purchases p ON e.tenant=p.tenant AND e.order_id=p.id
    WHERE e.tenant=${tenant} AND e.order_id=${id} ORDER BY revision DESC LIMIT 1`);
    if ((prev?.revision ?? 0) !== revision) throw new SupportError('CONFLICT');
    const open = prev?.action === 'message';
    if (!open && (staff || action !== 'message')) throw new SupportError('CONFLICT');
    if (action === 'replace' && (!staff || order.kind !== 'card' || !prev?.covered))
      throw new SupportError('FORBIDDEN');
    const cards = action === 'replace' ? await exchange(tx, tenant, id, order.sku, revision + 1) : null;
    await tx.execute(sql`
    INSERT INTO support_events(tenant,order_id,revision,actor,staff,action,body,opened_at,old_card,new_card,replacement_cost)
    VALUES (${tenant},${id},${revision + 1},${buyer},${staff},${action},${body},
    CASE WHEN ${open} THEN (SELECT opened_at FROM support_events WHERE tenant=${tenant} AND order_id=${id} AND revision=${revision})
    ELSE clock_timestamp() END,${cards?.old ?? null},${cards?.fresh ?? null},${cards?.cost ?? null})`);
  });
}
