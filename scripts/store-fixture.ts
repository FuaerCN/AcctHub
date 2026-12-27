import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { post } from '../packages/ledger/index.ts';

export async function fixture(db: PostgresJsDatabase) {
  const tenant = randomUUID(),
    buyer = randomUUID(),
    token = randomBytes(32).toString('hex');
  const digest = createHash('sha256').update(token).digest('hex');
  await db.transaction(async (tx) => {
    await tx.execute(
      sql`insert into store_sessions values (${digest},${tenant},${buyer},now()+interval '1 hour')`
    );
    await tx.execute(sql`insert into offers values (${tenant},gen_random_uuid(),'单人数字授权',1290,500,3)`);
    await post(tx, tenant, 'opening', 'inventory', 'equity', 1500n);
    await post(tx, tenant, 'receipt', 'cash', `wallet:${buyer}`, 5000n);
  });
  return { tenant, token };
}
