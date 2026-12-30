import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';

export function checkoutHolds(tx: Db, tenant: string, buyer: string, id: string) {
  return tx.execute<{
    debit: string;
    credit: string;
    cents: string;
  }>(sql`select debit,credit,cents::text from ledger_entries where tenant=${tenant} and event in
   (${`checkout_hold:wallet:${buyer}:${id}`},${`checkout_hold:promo:${buyer}:${id}`}) order by debit`);
}
