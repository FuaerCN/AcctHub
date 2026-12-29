import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import type { FormAnswers } from '../contracts/forms.ts';
import { captureForm, offerForm } from '../store/forms.ts';
import { type Actor, buy, Conflict, finish } from '../store/index.ts';

export function listGroups(db: Db, { tenant, buyer }: Actor) {
  return db.execute(sql`
 select ${offerForm} as form,g.id,g.sku,o.title,o.kind,g.goal,g.deadline,g.price::text,g.state,
   (select count(*)::int from purchases where tenant=g.tenant and group_id=g.id) as joined,
   exists(select 1 from purchases where tenant=g.tenant and group_id=g.id and buyer=${buyer}) as mine,
   (g.state='open' and g.deadline>statement_timestamp() and g.price<o.price and g.price>=o.cost and saleable_stock(o.tenant,o.sku)>0) as available
 from group_sales g join offers o using(tenant,sku)
 where g.tenant=${tenant} and g.state='open' and o.published and not o.restricted
 order by mine desc,g.deadline,g.id`);
}

export async function createGroup(
  db: Db,
  actor: Actor,
  input: { sku: string; price: string; goal: number; deadline: string }
) {
  if (actor.role !== 'admin') throw new Conflict('FORBIDDEN');
  const { tenant, buyer } = actor;
  const [row] = await db.execute<{ id: string }>(sql`
 insert into group_sales(tenant,organizer,sku,price,goal,deadline)
 select tenant,${buyer},sku,${input.price},${input.goal},${input.deadline} from offers
 where tenant=${tenant} and sku=${input.sku} and published and not restricted and available>=${input.goal}
 and price>${input.price} and cost<=${input.price} and ${input.price}::bigint>0
 and ${input.deadline}::timestamptz>clock_timestamp()
 and ${input.deadline}::timestamptz<=clock_timestamp()+interval '30 days'
 returning id`);
  if (!row) throw new Conflict('INVALID');
  return row;
}

export async function joinGroup(db: Db, actor: Actor, id: string, expectedCents: string, form?: FormAnswers) {
  const { tenant, buyer } = actor;
  if (actor.role !== 'agent' && actor.role !== 'member') throw new Conflict('FORBIDDEN');
  return db.transaction(async (tx) => {
    // 同一把团锁串行化参团和流团。锁后再读取人数，避免读取等待前的旧快照。
    const [group] = await tx.execute<{ sku: string; price: string; state: string; goal: number }>(sql`
   select sku,price::text,state,goal from group_sales where tenant=${tenant} and id=${id} for update`);
    if (!group) throw new Conflict('NOT_FOUND');
    if (group.price !== expectedCents) throw new Conflict('PRICE_CHANGED');
    const [prior] = await tx.execute<{ id: string }>(
      sql`select id from purchases where tenant=${tenant} and group_id=${id} and buyer=${buyer}`
    );
    if (prior) {
      if (form) await captureForm(tx, actor, { sku: group.sku, requestId: id, form }, true);
      return prior;
    }
    if (group.state !== 'open') throw new Conflict('ORDER_FINAL');
    const { id: order } = await buy(
      tx,
      actor,
      { sku: group.sku, requestId: id, form, expectedCents },
      'store',
      {
        id,
        price: group.price,
      }
    );
    // 等待库存或余额锁期间可能跨过截止点，超时回滚整个预占事务。
    const changed = await tx.execute(sql`update group_sales set state=case when
    (select count(*) from purchases where tenant=${tenant} and group_id=${id})=goal then 'formed' else 'open' end
   where tenant=${tenant} and id=${id} and deadline>clock_timestamp() returning id`);
    if (!changed.length) throw new Conflict('ORDER_FINAL');
    return { id: order };
  });
}

export async function expireGroups(db: Db) {
  let expired = 0,
    failed = 0;
  for (let i = 0; i < 20; i++) {
    const result = await db.transaction(async (tx) => {
      const [row] = await tx.execute<{ tenant: string; id: string }>(sql`
    select tenant,id from group_sales where state='open' and deadline<=statement_timestamp()
      and (retry_at is null or retry_at<=statement_timestamp())
    order by deadline,id limit 1 for update skip locked`);
      if (!row) return 'idle';
      const { tenant, id } = row;
      try {
        await tx.transaction(async (work) => {
          await work.execute(
            sql`update group_sales set state='expired',retry_at=null where tenant=${tenant} and id=${id}`
          );
          const orders = await work.execute<{ id: string; buyer: string }>(sql`
      select id,buyer from purchases where tenant=${tenant} and group_id=${id} order by buyer`);
          for (const order of orders) {
            const receipt = await finish(
              work,
              { tenant, buyer: order.buyer },
              order.id,
              'refunded',
              'store',
              id
            );
            if (!receipt) throw new Error('参团订单丢失');
          }
        });
        return 'expired';
      } catch {
        // 回滚整团后延迟下次认领，单个异常团不能占满扫描窗口。
        await tx.execute(
          sql`update group_sales set retry_at=clock_timestamp()+interval '1 minute' where tenant=${tenant} and id=${id}`
        );
        console.error('拼团退款未完成，稍后重试', { tenant, id });
        return 'failed';
      }
    });
    if (result === 'idle') break;
    if (result === 'expired') expired++;
    else failed++;
  }
  return { expired, failed };
}
