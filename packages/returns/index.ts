import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { useOriginalFunds } from '../finance/refund-routing.ts';
import { post } from '../ledger/index.ts';
import { type Gateway, verifyAccount } from '../payments/index.ts';

type Actor = { tenant: string; buyer: string };
type Row = {
  merchant: string;
  tenant: string;
  buyer: string;
  topup: string;
  cents: string;
  payment_id: string;
  refund_id: string | null;
  state: string;
};
const columns = sql`merchant,tenant,buyer,topup,cents::text,payment_id,refund_id,state`;
export class ReturnConflict extends Error {}
const receipt = z.object({
  id: z.string().startsWith('re_'),
  object: z.literal('refund'),
  amount: z.number().int().positive(),
  currency: z.literal('cny'),
  payment_intent: z.string().startsWith('pi_'),
  metadata: z.object({ merchant: z.string(), tenant: z.uuid(), buyer: z.uuid(), topup: z.uuid() }),
  status: z.enum(['succeeded', 'failed', 'canceled', 'pending', 'requires_action']),
});

async function reserve(db: Db, g: Gateway, a: Actor, id: string, reason: string) {
  return db.transaction(async (tx) => {
    const [paid] = await tx.execute<{ buyer: string; cents: string; payment_id: string }>(sql`
     SELECT buyer,cents::text,payment_id FROM topups WHERE tenant=${a.tenant} AND id=${id}
       AND merchant=${g.merchant} AND live=${g.live} AND state='paid' FOR UPDATE`);
    if (!paid || paid.buyer === a.buyer) throw new ReturnConflict();
    const wallet = `wallet:${paid.buyer}`;
    const [entry] = await tx.execute(sql`SELECT 1 FROM ledger_entries WHERE tenant=${a.tenant}
     AND event=${`topup:${id}`} AND debit='stripe_clearance' AND credit=${wallet} AND cents=${paid.cents}`);
    if (!entry) throw new ReturnConflict();
    const [row] =
      await tx.execute<Row>(sql`INSERT INTO stripe_returns(merchant,tenant,buyer,topup,payment_id,actor,cents,live,reason)
     VALUES(${g.merchant},${a.tenant},${paid.buyer},${id},${paid.payment_id},${a.buyer},${paid.cents},${g.live},${reason})
     ON CONFLICT(topup) DO NOTHING RETURNING ${columns}`);
    if (!row) return null;
    if (!(await useOriginalFunds(tx, a.tenant, 'stripe', id))) throw new ReturnConflict();
    await post(tx, a.tenant, `return_hold:${id}`, wallet, 'stripe_refund_pending', BigInt(paid.cents));
    return row;
  });
}

/** 只接受支付主体、币种、业务归属及全额均匹配的复核结果。 */
async function verifyAndPost(db: Db, row: Row, value: unknown) {
  const parsed = receipt.safeParse(value);
  if (!parsed.success) throw new ReturnConflict();
  const r = parsed.data;
  if (
    r.payment_intent !== row.payment_id ||
    String(r.amount) !== row.cents ||
    r.metadata.merchant !== row.merchant ||
    r.metadata.tenant !== row.tenant ||
    r.metadata.buyer !== row.buyer ||
    r.metadata.topup !== row.topup
  )
    throw new ReturnConflict();
  const state =
    r.status === 'succeeded' ? 'succeeded' : ['failed', 'canceled'].includes(r.status) ? 'failed' : 'pending';
  return db.transaction(async (tx) => {
    const [current] =
      await tx.execute<Row>(sql`SELECT ${columns} FROM stripe_returns WHERE tenant=${row.tenant}
    AND topup=${row.topup} FOR UPDATE`);
    if (!current || (current.refund_id && current.refund_id !== r.id)) throw new ReturnConflict();
    if (current.state === 'succeeded' || current.state === 'failed') return current.state;
    await tx.execute(sql`UPDATE stripe_returns SET refund_id=${r.id},state=${state},
    resolved_at=CASE WHEN ${state === 'pending'} THEN NULL ELSE clock_timestamp() END
    WHERE topup=${row.topup}`);
    if (state !== 'pending') {
      const success = state === 'succeeded';
      await post(
        tx,
        row.tenant,
        `${success ? 'return_paid' : 'return_release'}:${row.topup}`,
        'stripe_refund_pending',
        success ? 'stripe_clearance' : `wallet:${row.buyer}`,
        BigInt(row.cents)
      );
    }
    return state;
  });
}

async function verifyRemote(db: Db, g: Gateway, row: Row) {
  if (row.state === 'succeeded' || row.state === 'failed') return row.state;
  await verifyAccount(g);
  let found: unknown;
  try {
    if (row.refund_id) {
      const r = await g.stripe.refunds.retrieve(row.refund_id);
      if (r.id !== row.refund_id) return row.state;
      found = r;
    } else {
      const page = await g.stripe.refunds.list({ payment_intent: row.payment_id, limit: 100 });
      const matches = page.data.filter((r) => r.metadata?.topup === row.topup);
      if (page.has_more || matches.length !== 1) return row.state;
      found = matches[0];
    }
  } catch {
    return row.state;
  }
  return verifyAndPost(db, row, found);
}

export async function start(db: Db, g: Gateway, a: Actor, id: string, reason: string) {
  if (a.tenant !== g.tenant) throw new ReturnConflict();
  await verifyAccount(g);
  const row = await reserve(db, g, a, id, reason);
  if (!row) return check(db, g, a.tenant, id);
  // 仅认领成功的调用可以发送一次。进程中断、渠道无响应、身份不符均保留待核对款。
  try {
    const created = await g.stripe.refunds.create(
      {
        payment_intent: row.payment_id,
        amount: Number(row.cents),
        metadata: { merchant: g.merchant, tenant: row.tenant, buyer: row.buyer, topup: id },
      },
      { idempotencyKey: `accthub-return-${id}`, maxNetworkRetries: 0 }
    );
    if (created.id?.startsWith('re_')) row.refund_id = created.id;
  } catch {
    /* 创建结果未知时按原支付单查询 */
  }
  return verifyRemote(db, g, row);
}
export async function check(db: Db, g: Gateway, tenant: string, id: string) {
  if (tenant !== g.tenant) throw new ReturnConflict();
  const [row] = await db.execute<Row>(sql`SELECT ${columns} FROM stripe_returns WHERE tenant=${tenant}
   AND topup=${id} AND merchant=${g.merchant} AND live=${g.live}`);
  if (!row) throw new ReturnConflict();
  return verifyRemote(db, g, row);
}
export async function recoverReturns(db: Db, g: Gateway) {
  const rows = await db.execute<{ tenant: string; topup: string }>(sql`
   WITH due AS (SELECT topup FROM stripe_returns WHERE tenant=${g.tenant} AND merchant=${g.merchant} AND live=${g.live} AND resolved_at IS NULL AND next_check<=clock_timestamp()
     ORDER BY next_check,topup LIMIT 8 FOR UPDATE SKIP LOCKED)
   UPDATE stripe_returns r SET attempts=attempts+1,next_check=clock_timestamp()+interval '2 minutes'*least(15,attempts+1)
     FROM due WHERE r.topup=due.topup RETURNING r.tenant,r.topup`);
  const results = await Promise.allSettled(rows.map((r) => check(db, g, r.tenant, r.topup)));
  if (results.some((r) => r.status === 'rejected')) throw new Error('原路退款复核结果不一致');
  return rows.length;
}

export async function list(db: Db, g: Gateway, tenant: string, id: string | null) {
  if (tenant !== g.tenant) throw new ReturnConflict();
  return db.execute(sql`SELECT t.id,t.cents::text,a.email,t.paid_at AS at,coalesce(r.state,'available') AS state,
   r.reason,r.refund_id AS receipt FROM topups t JOIN accounts a ON a.tenant=t.tenant AND a.buyer=t.buyer
   LEFT JOIN stripe_returns r ON r.topup=t.id WHERE t.tenant=${tenant} AND t.state='paid' AND t.merchant=${g.merchant} AND t.live=${g.live}
   AND (${id}::uuid IS NULL OR t.id=${id})
   ORDER BY (r.resolved_at IS NULL AND r.topup IS NOT NULL) DESC,t.paid_at DESC,t.id LIMIT 50`);
}
