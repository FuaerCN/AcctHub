import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { BuyCommand, Order } from '../contracts/store.ts';
import { enqueue } from '../jobs/index.ts';
import { post } from '../ledger/index.ts';
import { quote } from '../money/index.ts';

type Db = PostgresJsDatabase;
export type Actor = { tenant: string; buyer: string };
export type Purchase = Order;
export class Conflict extends Error {}
const fields = sql`id,sku,title,price::text,state`;

export async function buy(db: Db, actor: Actor, input: BuyCommand) {
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    // 先确定请求归属。相同请求并发时，后到者在前一事务提交后重新读取。
    const key = JSON.stringify([tenant, buyer, input.requestId]);
    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${key},0))`);
    const [prior] = await tx.execute<Purchase>(
      sql`select ${fields} from purchases where tenant=${tenant} and buyer=${buyer} and request_id=${input.requestId}`
    );
    if (prior) {
      if (prior.sku !== input.sku || prior.price !== input.expectedCents)
        throw new Conflict('REQUEST_CHANGED');
      return prior;
    }
    const [item] = await tx.execute<{ title: string; price: string; cost: string; available: number }>(
      sql`select title,price::text,cost::text,available from offers where tenant=${tenant} and sku=${input.sku} for update`
    );
    if (!item?.available) throw new Conflict('SOLD_OUT');
    const { total } = quote(BigInt(item.price), 10000, 1);
    if (total.toString() !== input.expectedCents) throw new Conflict('PRICE_CHANGED');
    const [order] =
      await tx.execute<Purchase>(sql`insert into purchases(tenant,buyer,request_id,sku,title,price,cost)
 values(${tenant},${buyer},${input.requestId},${input.sku},${item.title},${item.price},${item.cost}) returning ${fields}`);
    await tx.execute(
      sql`update offers set available=available-1 where tenant=${tenant} and sku=${input.sku}`
    );
    await post(tx, tenant, `reserve:${order.id}`, `wallet:${buyer}`, 'unearned', total);
    await enqueue(tx, tenant, `reserved:${order.id}`, { orderId: order.id, state: order.state });
    return order;
  });
}

export async function finish(db: Db, { tenant, buyer }: Actor, id: string, target: 'claimed' | 'refunded') {
  return db.transaction(async (tx) => {
    const [order] = await tx.execute<Purchase & { cost: string }>(
      sql`select ${fields},cost::text from purchases where tenant=${tenant} and buyer=${buyer} and id=${id} for update`
    );
    if (!order) return null;
    const { cost, ...result } = order;
    if (order.state === target) return result;
    if (order.state !== 'reserved') throw new Conflict('ORDER_FINAL');
    if (target === 'refunded') {
      await tx.execute(
        sql`update offers set available=available+1 where tenant=${tenant} and sku=${order.sku}`
      );
      await post(tx, tenant, `refund:${id}`, 'unearned', `wallet:${buyer}`, BigInt(order.price));
    } else {
      await post(tx, tenant, `sale:${id}`, 'unearned', 'sales', BigInt(order.price));
      if (BigInt(cost) > 0n) await post(tx, tenant, `cost:${id}`, 'cost_of_sales', 'inventory', BigInt(cost));
    }
    await tx.execute(
      sql`update purchases set state=${target},finished_at=now() where id=${id} and tenant=${tenant}`
    );
    await enqueue(tx, tenant, `${target}:${id}`, { orderId: id, state: target });
    return { ...result, state: target };
  });
}
