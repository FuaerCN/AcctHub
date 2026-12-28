import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { type Actor, Conflict } from '../store/index.ts';
import { expiredOrder, restore } from '../store/rescue.ts';
import { SupportError, submit } from '../support/index.ts';
import { sourceId } from './protocol.ts';

export const retry = z.strictObject({ source: sourceId.optional() });
export const replacement = retry.extend({
  revision: z.int().positive(),
  note: z.string().trim().max(500).default(''),
});
export const manual = z.strictObject({
  code: z
    .string()
    .trim()
    .min(1)
    .max(2048)
    .refine((code) => !code.includes('\0') && !/[\r\n]/.test(code)),
  source: z.string().trim().max(80).optional(),
  cost: z
    .string()
    .regex(/^(0|[1-9]\d{0,11})$/)
    .optional(),
});
export type Target = { order: string; ticket?: number; revision: number; note: string };
export async function warranty(db: Db, a: Actor, ticket: number, revision: number) {
  const [row] = await db.execute<{ id: string; sku: string; cost: string }>(sql`
 SELECT p.id,p.sku,o.cost::text FROM support_tickets t JOIN purchases p ON p.tenant=t.tenant AND p.id=t.order_id
 JOIN offers o ON o.tenant=p.tenant AND o.sku=p.sku
 JOIN LATERAL (SELECT action,revision,opened_at FROM support_events e WHERE e.tenant=t.tenant AND e.order_id=t.order_id ORDER BY revision desc limit 1) e ON true
 WHERE t.tenant=${a.tenant} AND t.id=${ticket} AND t.topic='after_sale' AND p.kind='card' AND p.state='claimed' AND p.buyer<>${a.buyer}
 AND e.action='message' AND e.revision=${revision} AND e.opened_at<p.finished_at+p.warranty_days*interval '24 hours'
 AND NOT EXISTS(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id) FOR UPDATE OF p`);
  if (!row) throw new Conflict('STALE');
  return row;
}
export async function lockOrder(tx: Db, a: Actor, order: string) {
  const row = await expiredOrder(tx, a.tenant, order);
  await ensureIdle(tx, a.tenant, order);
  return row;
}
async function ensureIdle(tx: Db, tenant: string, id: string) {
  const pending = await tx.execute(
    sql`select 1 from upstream_rescues r join upstream_orders u using(tenant,request_id) where r.tenant=${tenant} and r.order_id=${id} and u.state in ('unknown','review')`
  );
  if (pending.length) throw new Conflict('CONFLICT');
}
export async function plan(tx: Db, a: Actor, request: string, sku: string, target: Target) {
  const { order, ticket, revision, note } = target;
  const item = ticket ? await warranty(tx, a, ticket, revision) : await expiredOrder(tx, a.tenant, order);
  if (item.sku !== sku || ('id' in item && item.id !== order)) throw new Conflict('STALE');
  await ensureIdle(tx, a.tenant, order);
  await tx.execute(
    sql`insert into upstream_rescues(tenant,actor,request_id,order_id,ticket,revision,note) values(${a.tenant},${a.buyer},${request},${order},${ticket ?? null},${revision},${note})`
  );
}
export async function apply(tx: Db, tenant: string, requestId: string) {
  const [row] = await tx.execute<{
    actor: string;
    id: string;
    ticket: number | null;
    revision: number;
    note: string;
  }>(
    sql`select actor,order_id as id,ticket,revision,note from upstream_rescues where tenant=${tenant} and request_id=${requestId}`
  );
  if (!row) return;
  const actor = { tenant, buyer: row.actor, role: 'admin' } as const;
  // 外部已付款，若退款或工单更新抢先提交，仅入库并保留记录，禁止再次扣款。
  try {
    await tx.transaction(async (inner) => {
      if (row.ticket)
        await submit(
          inner,
          actor,
          { orderId: row.id, revision: row.revision, action: 'replace', body: row.note || '上游补发' },
          undefined,
          requestId
        );
      else await restore(inner, actor, row.id, { action: 'retry', requestId });
      await inner.execute(
        sql`update upstream_rescues set applied_at=clock_timestamp() where tenant=${tenant} and request_id=${requestId}`
      );
    });
  } catch (e) {
    if (!(e instanceof Conflict || e instanceof SupportError)) throw e;
  }
}
export async function result(db: Db, tenant: string, id: string) {
  const [row] = await db.execute<{
    order: string;
    applied: boolean;
    source: string;
    cost: string;
    remote: string | null;
  }>(
    sql`select r.order_id as "order",r.applied_at is not null as applied,u.source,u.cents::text as cost,u.remote_id as remote from upstream_rescues r join upstream_orders u using(tenant,request_id) where r.tenant=${tenant} and r.request_id=${id}`
  );
  if (!row) throw new Conflict('NOT_FOUND');
  return row;
}
export async function delivered(db: Db, tenant: string, ticket: number) {
  const [row] = await db.execute<{ order: string; request: string; mail: string | null }>(
    sql`select order_id as "order",request_id as request,mail from upstream_rescues where tenant=${tenant} and ticket=${ticket} and applied_at is not null order by revision desc limit 1`
  );
  return row;
}
export async function recordMail(db: Db, tenant: string, id: string, status: string) {
  await db.execute(
    sql`update upstream_rescues set mail=${status} where tenant=${tenant} and request_id=${id} and mail is distinct from 'sent'`
  );
}
