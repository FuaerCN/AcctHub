import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { SupportError, submit } from './index.ts';

type Actor = Parameters<typeof submit>[1];
type Start = { orderId?: string; subject: string; topic: string; body: string };
type Reply = { revision: number; action: 'message' | 'close'; body: string };
const staff = (actor: Actor) => actor.role === 'admin' || actor.duty === 'support';

export async function openTicket(db: Db, actor: Actor, input: Start) {
  const { tenant, buyer } = actor;
  const { orderId, subject, topic, body } = input;
  if (topic === 'after_sale') {
    if (!orderId) throw new SupportError('NOT_FOUND');
    const id = await submit(db, actor, { orderId, action: 'message', revision: 0, body }, subject);
    if (!id) throw new SupportError('CONFLICT');
    return id;
  }
  return db.transaction(async (tx) => {
    if (orderId) {
      const [own] = await tx.execute(
        sql`SELECT id FROM purchases WHERE tenant=${tenant} AND buyer=${buyer} AND id=${orderId}`
      );
      if (!own) throw new SupportError('NOT_FOUND');
    }
    const [ticket] = await tx.execute<{ id: number }>(sql`
      INSERT INTO support_tickets(tenant,buyer,order_id,subject,topic)
      VALUES (${tenant},${buyer},${orderId ?? null},${subject},${topic}) RETURNING id`);
    await tx.execute(sql`
      INSERT INTO support_messages(tenant,ticket_id,revision,actor,staff,action,body)
      VALUES (${tenant},${ticket.id},1,${buyer},false,'message',${body})`);
    return ticket.id;
  });
}

export async function respond(db: Db, actor: Actor, id: number, input: Reply) {
  const { tenant, buyer } = actor;
  const { action, revision, body } = input;
  return db.transaction(async (tx) => {
    const [ticket] = await tx.execute<{ order_id: string | null; own: boolean; topic: string }>(sql`
      SELECT order_id,buyer=${buyer} AS own,topic FROM support_tickets
      WHERE tenant=${tenant} AND id=${id} AND (buyer=${buyer} OR ${staff(actor)}) FOR UPDATE`);
    if (!ticket) throw new SupportError('NOT_FOUND');
    if (ticket.topic === 'after_sale' && ticket.order_id) {
      await submit(tx, actor, { orderId: ticket.order_id, ...input });
      return;
    }
    const [last] = await tx.execute<{ revision: number; action: string }>(sql`
      SELECT revision,action FROM support_messages WHERE tenant=${tenant} AND ticket_id=${id}
      ORDER BY revision DESC LIMIT 1`);
    if (!last || last.revision !== revision || last.action !== 'message') throw new SupportError('CONFLICT');
    await tx.execute(sql`
      INSERT INTO support_messages(tenant,ticket_id,revision,actor,staff,action,body)
      VALUES (${tenant},${id},${revision + 1},${buyer},${!ticket.own},${action},${body})`);
  });
}

// 售后和未关联质保的咨询共用同一列表。只在查看详情时读取消息正文。
const conversation = sql`
 SELECT revision,created_at,action,staff,body FROM support_events
 WHERE t.topic='after_sale' AND tenant=t.tenant AND order_id=t.order_id
 UNION ALL
 SELECT revision,created_at,action,staff,body FROM support_messages
 WHERE t.topic<>'after_sale' AND tenant=t.tenant AND ticket_id=t.id`;

export function tickets(db: Db, actor: Actor, page: number, inbox: boolean, id?: number) {
  const { tenant, buyer } = actor;
  if (inbox && !staff(actor)) throw new SupportError('FORBIDDEN');
  return db.execute(sql`
  SELECT t.id,t.topic,t.subject,EXISTS(SELECT 1 FROM branch_escalations e WHERE e.tenant=t.tenant AND e.ticket=t.id) AS escalated,t.order_id AS "orderId",t.buyer=${buyer} AS own,
    a.email,t.created_at AS "createdAt",e.created_at AS "updatedAt",e.action,e.revision,e.staff,
    count(*) over()::int AS total,p.title,p.sku,p.price::text AS price,p.created_at AS "purchasedAt",p.channel,p.state,
    p.warranty_days AS days,p.finished_at AS "finishedAt",
    (SELECT cp.provider FROM checkout_payments cp WHERE cp.tenant=t.tenant AND cp.buyer=t.buyer AND cp.checkout_id=p.request_id AND cp.state='applied' LIMIT 1) AS provider,
    EXISTS(SELECT 1 FROM order_reversals r WHERE r.tenant=t.tenant AND r.order_id=t.order_id) AS reversed,
    ${
      id
        ? sql`(SELECT jsonb_agg(jsonb_build_object('revision',revision,'at',created_at,'staff',staff,'body',body,'action',action) ORDER BY revision)
      FROM (${conversation}) m)`
        : sql`null`
    } AS messages
  FROM support_tickets t
  JOIN accounts a ON a.tenant=t.tenant AND a.buyer=t.buyer
  LEFT JOIN purchases p ON p.tenant=t.tenant AND p.id=t.order_id AND p.buyer=t.buyer
  JOIN LATERAL (SELECT revision,action,staff,created_at FROM (${conversation}) c ORDER BY revision DESC LIMIT 1) e ON true
  WHERE t.tenant=${tenant} AND (t.buyer=${buyer} OR ${staff(actor) && (inbox || !!id)})
    ${id ? sql`AND t.id=${id}` : sql``}
  ORDER BY e.created_at DESC,t.id DESC LIMIT 25 OFFSET ${page * 25}`);
}

export async function escalate(db: Db, a: Actor, slug: string, id: number, note: string) {
  if (a.role !== 'agent') throw new SupportError('FORBIDDEN');
  return db.transaction(async (tx) => {
    const [ticket] = await tx.execute<{ tenant: string }>(sql`
 SELECT t.tenant FROM support_tickets t JOIN branches b ON b.branch=t.tenant JOIN tenants shop ON shop.tenant=b.branch
 WHERE shop.slug=${slug} AND b.parent=${a.tenant} AND b.agent=${a.buyer} AND t.id=${id}
 FOR UPDATE OF t`);
    if (!ticket) throw new SupportError('NOT_FOUND');
    const [prior] = await tx.execute(
      sql`select parent_ticket from branch_escalations where tenant=${ticket.tenant} and ticket=${id}`
    );
    if (prior) return { ok: true, status: 'escalated' };
    const [last] = await tx.execute(
      sql`select action from support_tickets t join lateral (select action from (${conversation}) v order by revision desc limit 1) m on true where t.tenant=${ticket.tenant} and t.id=${id}`
    );
    if (last?.action !== 'message') throw new SupportError('CONFLICT');
    const parentTicket = await openTicket(tx, a, {
      topic: 'other',
      subject: `分店工单 T${id}`,
      body: note || `分店工单 T${id} 需要协助，请联系分店代理。`,
    });
    await tx.execute(
      sql`insert into branch_escalations(tenant,ticket,parent,agent,parent_ticket) values(${ticket.tenant},${id},${a.tenant},${a.buyer},${parentTicket})`
    );
    return { ok: true, status: 'escalated' };
  });
}
