import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { useOriginalFunds } from '../finance/refund-routing.ts';
import { post } from '../ledger/index.ts';
import { type Payment, verify } from './chain.ts';
import { type Chain, Invalid } from './index.ts';

export function custody() {
  const origin = process.env.USDT_CUSTODY_ORIGIN,
    token = process.env.USDT_CUSTODY_TOKEN;
  if (
    !origin ||
    !token ||
    !origin.startsWith('https://') ||
    !URL.canParse(origin) ||
    new URL(origin).origin !== origin
  )
    return null;
  return { origin, token };
}
type Route = Payment & {
  tenant: string;
  topup: string;
  buyer: string;
  cents: string;
  payer: string;
  origin: string;
};
function details(row: Route) {
  return {
    id: row.topup,
    tenant: row.tenant,
    network: row.network,
    contract: row.contract,
    source: row.address,
    destination: row.payer,
    units: row.units,
    deposit: row.hash,
  };
}
const headers = (token: string) => ({ Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' });
export async function refund(
  db: Db,
  actor: { tenant: string; buyer: string; role?: string },
  id: string,
  chains: Chain[]
) {
  const cfg = custody();
  if (!cfg || actor.role !== 'admin') throw new Invalid();
  const row = await db.transaction(async (tx) => {
    const [deposit] = await tx.execute<Route>(sql`
 SELECT tenant,id AS topup,buyer,cents::text,network,address,contract,hash,units::text,payer
 FROM usdt_topups WHERE tenant=${actor.tenant} AND id=${id} AND state='paid' AND automatic AND buyer<>${actor.buyer} FOR UPDATE`);
    if (
      !deposit ||
      !chains.some(
        (n) =>
          n.network === deposit.network &&
          n.rpc &&
          n.contract === deposit.contract &&
          (n.network === 'TRC20' ? n.address : n.address.toLowerCase()) === deposit.address
      )
    )
      throw new Invalid();
    const inserted =
      await tx.execute(sql`INSERT INTO usdt_returns(tenant,topup,buyer,actor,cents,network,origin)
 VALUES(${deposit.tenant},${id},${deposit.buyer},${actor.buyer},${deposit.cents},${deposit.network},${cfg.origin})
 ON CONFLICT DO NOTHING RETURNING topup`);
    if (!inserted.length) return null;
    if (!(await useOriginalFunds(tx, actor.tenant, 'usdt', id))) throw new Invalid();
    await post(
      tx,
      actor.tenant,
      `usdt_hold:${id}`,
      `wallet:${deposit.buyer}`,
      'usdt_refund_pending',
      BigInt(deposit.cents)
    );
    return deposit;
  });
  if (!row) return;
  // 先提交冻结，再仅提交一次。无论 POST 回执如何，后续只能按原号查询。
  try {
    const response = await fetch(`${cfg.origin}/v1/refunds`, {
      method: 'POST',
      redirect: 'error',
      headers: { ...headers(cfg.token), 'Idempotency-Key': id },
      body: JSON.stringify(details(row)),
      signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel();
  } catch {
    // 超时不能推定托管方未受理。
  }
}
const receipt = z.discriminatedUnion('state', [
  z.object({
    state: z.literal('paid'),
    txid: z
      .string()
      .regex(/^(0x)?[0-9a-f]{64}$/i)
      .transform((v) => v.toLowerCase().replace(/^0x/, '')),
  }),
  z.object({
    state: z.literal('failed'),
    final: z.literal(true),
    broadcast: z.literal(false),
    txid: z.null(),
  }),
]);
async function resolve(db: Db, row: Route, chain: Chain, token: string) {
  const response = await fetch(`${row.origin}/v1/refunds/${row.topup}`, {
    headers: headers(token),
    redirect: 'error',
    signal: AbortSignal.timeout(7000),
  });
  if (!response.ok) return;
  const data = z.record(z.string(), z.unknown()).parse(await response.json());
  if (!Object.entries(details(row)).every(([key, value]) => data[key] === value)) return;
  const parsed = receipt.safeParse(data);
  if (!parsed.success) return;
  const status = parsed.data.state;
  const txid = parsed.data.state === 'paid' ? parsed.data.txid : null;
  const event = txid ? await verify(chain, { ...row, hash: txid }, row.payer) : null;
  if (txid && !event) return;
  await db.transaction(async (tx) => {
    const changed =
      await tx.execute(sql`UPDATE usdt_returns SET state=${status},hash=${txid},event_index=${event?.index ?? null},resolved_at=clock_timestamp()
 WHERE tenant=${row.tenant} AND topup=${row.topup} AND state='unknown'
 AND (${status}='failed' OR ${event?.at ?? null}::timestamptz BETWEEN date_trunc('second',created_at) AND clock_timestamp()) RETURNING topup`);
    if (!changed.length) return;
    const ok = status === 'paid';
    await post(
      tx,
      row.tenant,
      `${ok ? 'usdt_paid' : 'usdt_release'}:${row.topup}`,
      'usdt_refund_pending',
      ok ? 'usdt_clearance' : `wallet:${row.buyer}`,
      BigInt(row.cents)
    );
  });
}
export async function pollReturns(db: Db, chains: Chain[]) {
  const cfg = custody();
  if (!cfg) return;
  const rows = await db.execute<Route>(sql`
 WITH due AS (SELECT topup FROM usdt_returns WHERE state='unknown' AND origin=${cfg.origin} AND next_check<=now()
 ORDER BY next_check,topup LIMIT 4 FOR UPDATE SKIP LOCKED), batch AS (
 UPDATE usdt_returns r SET checks=checks+1,next_check=clock_timestamp()+interval '1 minute'*least(30,checks+1)
 FROM due d WHERE r.topup=d.topup RETURNING r.*)
 SELECT b.tenant,b.topup,b.buyer,b.cents::text,b.network,b.origin,
 t.hash,t.contract,t.address,t.payer,t.units::text,t.required FROM batch b JOIN usdt_topups t ON t.id=b.topup`);
  const attempts = await Promise.allSettled(
    rows.map(async (row) => {
      const chain = chains.find((n) => n.network === row.network && n.rpc);
      if (chain) await resolve(db, row, chain, cfg.token);
    })
  );
  if (attempts.some((a) => a.status === 'rejected')) throw new Error('托管退款查询未完成');
}
