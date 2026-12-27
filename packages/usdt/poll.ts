import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { post } from '../ledger/index.ts';
import { type Payment, verify } from './chain.ts';
import { type Chain, networks } from './index.ts';
import { pollReturns } from './returns.ts';

type Deposit = Payment & { id: string; tenant: string; buyer: string; cents: string };
async function confirm(db: Db, row: Deposit, chain: Chain) {
  const event = await verify(chain, row);
  if (!event) return;
  await db.transaction(async (tx) => {
    const saved =
      await tx.execute(sql`UPDATE usdt_topups SET state='paid',payer=${event.payer},reviewed_at=clock_timestamp(),
 event_index=${event.index},confirmations=${event.confirmations},transferred_at=${event.at}
 WHERE id=${row.id} AND tenant=${row.tenant} AND state='review' AND automatic AND hash=${row.hash}
 AND required<=${event.confirmations} AND ${event.at}::timestamptz>=date_trunc('second',created_at)
 AND ${event.at}::timestamptz<expires_at AND ${event.at}::timestamptz<=clock_timestamp() RETURNING id`);
    if (!saved.length) return;
    await post(tx, row.tenant, `usdt:${row.id}`, 'usdt_clearance', `wallet:${row.buyer}`, BigInt(row.cents));
  });
}
async function deposits(db: Db, chains: Chain[]) {
  const rows = await db.execute<Deposit>(sql`WITH due AS (
 SELECT id FROM usdt_topups WHERE automatic AND state='review' AND next_check<=now() AND checks<96
 ORDER BY next_check,id LIMIT 8 FOR UPDATE SKIP LOCKED)
 UPDATE usdt_topups t SET checks=checks+1,next_check=clock_timestamp()+interval '30 seconds'*least(checks+1,20)
 FROM due WHERE t.id=due.id RETURNING t.id,t.tenant,t.buyer,t.cents::text,t.network,t.hash,t.units::text,t.contract,t.address,t.required`);
  const results = await Promise.allSettled(
    rows.map(async (row) => {
      const chain = chains.find((c) => c.network === row.network);
      if (chain) await confirm(db, row, chain);
    })
  );
  if (results.some((r) => r.status === 'rejected')) throw new Error('链上核单暂未完成');
}
export async function pollUsdt(db: Db, chains = networks()) {
  if (!chains.some((c) => c.rpc)) return;
  const results = await Promise.allSettled([deposits(db, chains), pollReturns(db, chains)]);
  if (results.some((r) => r.status === 'rejected')) throw new Error('USDT 对账未完成');
}
