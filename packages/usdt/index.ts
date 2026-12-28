import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { receive } from '../store/tenders.ts';
import { validTron } from './chain.ts';
import { marketRate } from './rate.ts';

type Db = PostgresJsDatabase;
type Actor = { tenant: string; buyer: string; role?: string };
const network = z.enum(['TRC20', 'ERC20', 'BEP20']);
const chain = z
  .object({
    network,
    address: z.string(),
    contract: z.string(),
    confirmations: z.number().int().positive().max(100000),
    cnyRate: z.string().regex(/^[1-9]\d?\.\d{4}$/),
    rpc: z.url({ protocol: /^https$/ }).optional(),
  })
  .refine((c) => {
    const address = c.network === 'TRC20' ? /^T[1-9A-HJ-NP-Za-km-z]{33}$/ : /^0x(?!0{40}$)[0-9a-f]{40}$/i;
    return (
      address.test(c.address) &&
      address.test(c.contract) &&
      (c.network !== 'TRC20' || (validTron(c.address) && validTron(c.contract))) &&
      c.address.toLowerCase() !== c.contract.toLowerCase() &&
      (!c.rpc ||
        (!new URL(c.rpc).username &&
          !new URL(c.rpc).password &&
          (c.network !== 'TRC20' || new URL(c.rpc).origin === c.rpc)))
    );
  });
export function networks(raw = process.env.USDT_NETWORKS) {
  if (!raw?.trim()) return [];
  return z
    .array(chain)
    .refine((rows) => new Set(rows.map((r) => r.network)).size === rows.length)
    .parse(JSON.parse(raw));
}
export const quoteInput = z
  .strictObject({
    requestId: z.uuid(),
    network,
    whole: z.number().int().min(1).max(100000).optional(),
    cents: z
      .string()
      .regex(/^[1-9]\d{0,7}$/)
      .optional(),
  })
  .refine((v) => (v.whole === undefined) !== (v.cents === undefined));
export const proofInput = z.strictObject({
  id: z.uuid(),
  hash: z
    .string()
    .regex(/^(0x)?[0-9a-f]{64}$/i)
    .transform((s) => s.toLowerCase().replace(/^0x/, '')),
});
export const decision = z.discriminatedUnion('action', [
  z.strictObject({ id: z.uuid(), action: z.literal('reject'), reason: z.string().trim().min(1).max(250) }),
  z.strictObject({
    id: z.uuid(),
    action: z.literal('confirm'),
    amount: z.string().regex(/^\d{1,6}\.\d{4}$/),
    confirmations: z.number().int().positive().max(2147483647),
    eventIndex: z.number().int().nonnegative().max(2147483647),
    at: z.iso.datetime(),
  }),
]);
export class Invalid extends Error {}
export type Chain = ReturnType<typeof networks>[number];
const cols = sql`id,network,address,contract,required,units::text,rate::text,cents::text,created_at AS created,expires_at AS expires,state,hash,reason,automatic,payer,source,
 (SELECT r.state FROM usdt_returns r WHERE r.topup=usdt_topups.id) AS "refund",
 (SELECT r.hash FROM usdt_returns r WHERE r.topup=usdt_topups.id) AS "refundHash"`;
export async function history(db: Db, { tenant, buyer, role }: Actor) {
  return db.execute(sql`SELECT ${cols},buyer=${buyer} AS own,case when buyer=${buyer} then request_id end AS "requestId",
    (SELECT a.email FROM accounts a WHERE a.tenant=usdt_topups.tenant AND a.buyer=usdt_topups.buyer) AS email
    FROM usdt_topups WHERE tenant=${tenant} AND
  (buyer=${buyer} OR (${role === 'admin'} AND (state='review' OR (state='paid' AND automatic)))) ORDER BY (state='review') DESC,created_at DESC LIMIT 100`);
}
export async function quote(
  db: Db,
  { tenant, buyer }: Actor,
  input: z.infer<typeof quoteInput>,
  config: ReturnType<typeof networks>
) {
  const n = config.find((c) => c.network === input.network);
  if (!n) throw new Invalid();
  const address = n.network === 'TRC20' ? n.address : n.address.toLowerCase();
  const matches = (r: { network: string; units: string; cents: string }) =>
    r.network === n.network &&
    (input.cents !== undefined
      ? r.cents === input.cents
      : BigInt(r.units) / 10000n === BigInt(input.whole ?? 0));
  const [existing] = await db.execute<{ network: string; units: string; cents: string }>(
    sql`SELECT network,units::text,cents::text FROM usdt_topups WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${input.requestId}`
  );
  if (existing) {
    if (!matches(existing)) throw new Invalid();
    return;
  }
  const rate = await marketRate(n.cnyRate);
  if (!rate) throw new Invalid();
  return db.transaction(async (tx) => {
    // 尾数在同一收款地址的有效时段内跨租户唯一，核验时同时校对区块时间。
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`usdt:${n.network}:${address}`},0))`
    );
    const [prior] = await tx.execute<{
      units: string;
      cents: string;
      network: string;
    }>(sql`SELECT units::text,network,cents::text FROM usdt_topups
     WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${input.requestId}`);
    if (prior) {
      if (!matches(prior)) throw new Invalid();
      return;
    }
    // 精确补差只在四舍五入后等于目标分值的区间内选择唯一尾数。
    const requested = BigInt(input.cents ?? 0);
    const base = input.cents
      ? (requested * 1000000n - 500001n) / BigInt(rate.value)
      : BigInt(input.whole ?? 0) * 10000n;
    const [candidate] = await tx.execute<{ units: string }>(sql`
   SELECT (${base.toString()}::bigint+i)::text AS units FROM generate_series(1,9999) i
   WHERE NOT EXISTS(SELECT 1 FROM usdt_topups WHERE network=${n.network} AND address=${address}
     AND units=${base.toString()}::bigint+i AND expires_at>date_trunc('second',transaction_timestamp()))
   ORDER BY i LIMIT 1`);
    if (!candidate || BigInt(candidate.units) > 1000009999n) throw new Invalid();
    const cents = (BigInt(candidate.units) * BigInt(rate.value) + 500000n) / 1000000n;
    if (input.cents && cents !== requested) throw new Invalid();
    await tx.execute(sql`INSERT INTO usdt_topups(tenant,buyer,request_id,network,address,contract,required,units,rate,cents,automatic,source)
   VALUES(${tenant},${buyer},${input.requestId},${n.network},${address},${n.contract},${n.confirmations},${candidate.units},${rate.value},${cents.toString()},${!!n.rpc},${rate.source})`);
  });
}
export async function proof(db: Db, a: Actor, input: z.infer<typeof proofInput>) {
  const rows = await db.execute(sql`UPDATE usdt_topups SET state='review',hash=${input.hash}
  WHERE tenant=${a.tenant} AND buyer=${a.buyer} AND id=${input.id} AND (state='open' OR (state='review' AND hash=${input.hash})) RETURNING id`);
  if (!rows.length) throw new Invalid();
}
export async function recheck(db: Db, a: Actor, id: string) {
  if (a.role !== 'admin') throw new Invalid();
  const rows = await db.execute(sql`UPDATE usdt_topups SET next_check=clock_timestamp(),checks=0
 WHERE tenant=${a.tenant} AND id=${id} AND state='review' AND automatic RETURNING id`);
  if (!rows.length) throw new Invalid();
}

export function review(db: Db, a: Actor, input: z.infer<typeof decision>) {
  if (a.role !== 'admin') throw new Invalid();
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{
      request_id: string;
      buyer: string;
      units: string;
      cents: string;
      state: string;
      event_index: number | null;
      reviewer: string | null;
    }>(sql`
    SELECT request_id,buyer,units::text,cents::text,state,event_index,reviewer FROM usdt_topups WHERE tenant=${a.tenant} AND id=${input.id} FOR UPDATE`);
    if (!row || row.buyer === a.buyer) throw new Invalid();
    if (
      row.state === 'paid' &&
      input.action === 'confirm' &&
      row.reviewer === a.buyer &&
      row.event_index === input.eventIndex &&
      row.units === input.amount.replace('.', '')
    )
      return;
    if (row.state !== 'review') throw new Invalid();
    if (input.action === 'reject') {
      await tx.execute(
        sql`UPDATE usdt_topups SET state='rejected',reviewer=${a.buyer},reviewed_at=now(),reason=${input.reason} WHERE id=${input.id}`
      );
      return;
    }
    if (row.units !== input.amount.replace('.', '')) throw new Invalid();
    const saved =
      await tx.execute(sql`UPDATE usdt_topups SET state='paid',reviewer=${a.buyer},reviewed_at=now(),event_index=${input.eventIndex},
     confirmations=${input.confirmations},transferred_at=${input.at}
   WHERE id=${input.id} AND NOT automatic AND required<=${input.confirmations}
     AND ${input.at}::timestamptz>=date_trunc('second',created_at) AND ${input.at}::timestamptz<expires_at
     AND ${input.at}::timestamptz<=clock_timestamp() RETURNING id`);
    if (!saved.length) throw new Invalid();
    await receive(tx, 'usdt', { ...row, tenant: a.tenant, id: input.id });
  });
}
