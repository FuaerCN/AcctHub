import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { checkoutHolds } from '../ledger/holds.ts';
import { post, postingGate } from '../ledger/index.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';

// 调用方已锁定结算单。同一结算的多个渠道单共用一次占用，不能随可用余额变化重算补差。
export async function holdFunds(
  tx: Db,
  { tenant, buyer }: Actor,
  id: string,
  kind: 'promo' | 'wallet',
  value: bigint
) {
  if (value <= 0n) throw new Conflict('PRICE_CHANGED');
  const account = `${kind}:${buyer}`;
  const [row] = await tx.execute<{ available: string }>(
    sql`with gate as materialized (${postingGate(tenant)}) select coalesce(lock_ledger_balance(${tenant},${account}),0)::text as available from gate`
  );
  if (BigInt(row.available) < value || (kind === 'wallet' && BigInt(row.available) !== value))
    throw new Conflict(kind === 'wallet' ? 'PRICE_CHANGED' : 'INSUFFICIENT');
  await post(tx, tenant, `checkout_hold:${account}:${id}`, account, `held_${account}`, value);
}

export async function releaseFunds(tx: Db, { tenant, buyer }: Actor, id: string) {
  const entries = await checkoutHolds(tx, tenant, buyer, id);
  for (const row of entries)
    await post(tx, tenant, `checkout_release:${row.debit}:${id}`, row.credit, row.debit, BigInt(row.cents));
}
