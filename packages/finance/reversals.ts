import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { balance, lockExistingBalance, post, postingGate } from '../ledger/index.ts';

import { creditReward, refundSplit } from './credits.ts';

type Db = PostgresJsDatabase;
export class FinanceConflict extends Error {}

export async function lockAgent(tx: Db, tenant: string, buyer: string) {
  await tx.execute(
    sql`WITH period_gate AS MATERIALIZED (${postingGate(tenant)}) SELECT pg_advisory_xact_lock(hashtextextended(${`withdraw:${tenant}:${buyer}`},0)) FROM period_gate`
  );
}
export async function outstanding(tx: Db, tenant: string, buyer: string) {
  return -(await balance(tx, tenant, `receivable:${buyer}`));
}

/** 同一受益人先持业务锁，再锁钱包，按发生时间逐笔回收并保留核销来源。 */
export async function offset(tx: Db, tenant: string, buyer: string, source: string) {
  const wallet = `wallet:${buyer}`;
  const rows = await tx.execute<{ order_id: string; remaining: string }>(sql`
   SELECT order_id,remaining::text FROM commission_debts WHERE tenant=${tenant}
     AND beneficiary=${buyer} AND remaining>0 ORDER BY created_at,order_id`);
  if (!rows.length) return;
  const [row] = await tx.execute<{ cents: string }>(sql`
   SELECT lock_ledger_balance(${tenant},${wallet})::text AS cents`);
  let available = BigInt(row?.cents ?? '0');
  for (const debt of rows) {
    if (!available) break;
    const due = BigInt(debt.remaining);
    const paid = available < due ? available : due;
    const [entry] = await tx.execute<{ id: string }>(sql`
     INSERT INTO commission_offsets(tenant,order_id,beneficiary,source,cents)
     VALUES(${tenant},${debt.order_id},${buyer},${source},${paid.toString()}) RETURNING id::text`);
    await post(tx, tenant, `offset:${entry.id}`, wallet, `receivable:${buyer}`, paid);
    available -= paid;
  }
}

export function reverse(
  db: Db,
  actor: { tenant: string; buyer: string },
  orderId: string,
  reason: string,
  viaParts = false
) {
  const { tenant, buyer } = actor;
  return db.transaction(async (tx) => {
    const [order] = await tx.execute<{ buyer: string; price: string; promo: string }>(sql`
     SELECT buyer,price::text,promo_cents::text AS promo FROM purchases WHERE tenant=${tenant} AND id=${orderId}
      AND state='claimed' FOR UPDATE`);
    if (!order) return false;
    if (
      !viaParts &&
      (
        await tx.execute(
          sql`select 1 from checkouts where tenant=${tenant} and order_id=${orderId} and cart_head is not null`
        )
      ).length
    )
      throw new FinanceConflict();
    if (order.buyer === buyer) throw new FinanceConflict();
    const [prior] = await tx.execute<{ actor: string; reason: string }>(sql`
     SELECT actor,reason FROM order_reversals WHERE tenant=${tenant} AND order_id=${orderId}`);
    if (prior) {
      if (prior.actor !== buyer || prior.reason !== reason) throw new FinanceConflict();
      return true;
    }
    const [parts] = await tx.execute<{ amount: string }>(sql`SELECT coalesce(sum(cents),0)::text AS amount
      FROM partial_refunds WHERE tenant=${tenant} AND order_id=${orderId} AND state<>'failed'`);
    if (BigInt(parts.amount) !== (viaParts ? BigInt(order.price) - BigInt(order.promo) : 0n))
      throw new FinanceConflict();
    // 即时购买会先占预收款和买家钱包。冲退在收入、钱包和应收款之前统一锁序。
    await lockExistingBalance(tx, tenant, 'unearned');
    const rows = await tx.execute<{ beneficiary: string; cents: string }>(sql`
     SELECT beneficiary,cents::text FROM commission_plan WHERE tenant=${tenant} AND purchase=${orderId}
       AND cents>0 ORDER BY beneficiary`);
    for (const { beneficiary } of rows) await lockAgent(tx, tenant, beneficiary);
    if (!viaParts)
      await refundSplit(tx, tenant, order.buyer, orderId, BigInt(order.price), BigInt(order.promo), true);
    else if (BigInt(order.promo) > 0n)
      await post(
        tx,
        tenant,
        `promo_reverse:${orderId}`,
        'sales',
        `promo:${order.buyer}`,
        BigInt(order.promo)
      );
    if (!viaParts) await creditReward(tx, tenant, orderId, true);
    await tx.execute(sql`INSERT INTO order_reversals(tenant,order_id,actor,reason,via_parts)
     VALUES(${tenant},${orderId},${buyer},${reason},${viaParts})`);
    if (viaParts) return true;
    for (const { beneficiary, cents } of rows) {
      const event = `clawback:${orderId}:${beneficiary}`;
      await post(tx, tenant, event, `receivable:${beneficiary}`, 'commission', BigInt(cents));
      await offset(tx, tenant, beneficiary, event);
    }
    return true;
  });
}

export async function reversals(db: Db, tenant: string, orderId: string | null) {
  return db.execute(sql`
   SELECT p.id,p.title,(p.price-p.promo_cents)::text AS price,p.promo_cents::text AS "promoCents",a.email,r.reason,p.finished_at AS at
   FROM purchases p JOIN accounts a ON a.tenant=p.tenant AND a.buyer=p.buyer
   LEFT JOIN order_reversals r ON r.tenant=p.tenant AND r.order_id=p.id
   WHERE p.tenant=${tenant} AND p.state='claimed' AND (${orderId}::uuid IS NULL OR p.id=${orderId})
   ORDER BY p.finished_at DESC,p.id LIMIT 30`);
}
