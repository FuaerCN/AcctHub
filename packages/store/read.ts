import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { Actor, Purchase } from './index.ts';
export async function session(db: PostgresJsDatabase, token: string) {
  const digest = createHash('sha256').update(token).digest('hex');
  const [actor] = await db.execute<Actor>(
    sql`select tenant,buyer from store_sessions where digest=${digest} and expires_at>statement_timestamp()`
  );
  return actor;
}
export async function snapshot(db: PostgresJsDatabase, { tenant, buyer }: Actor) {
  return await db.transaction(
    async (tx) => {
      const [wallet] = await tx.execute<{ amount: string }>(
        sql`select cents::text as amount from ledger_balances where tenant=${tenant} and account=${`wallet:${buyer}`}`
      );
      const offers = await tx.execute<{ sku: string; title: string; price: string; available: number }>(
        sql`select sku,title,price::text,available from offers where tenant=${tenant} order by title,sku`
      );
      const orders = await tx.execute<Purchase>(
        sql`select id,sku,title,price::text,state from purchases where tenant=${tenant} and buyer=${buyer} order by (state='reserved') desc,created_at desc,id desc limit 100`
      );
      return { balance: wallet?.amount ?? '0', offers, orders };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
