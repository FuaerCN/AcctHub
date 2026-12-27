import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { createTenant } from '../packages/identity/index.ts';
import { post } from '../packages/ledger/index.ts';

export async function fixture(db: PostgresJsDatabase) {
  const slug = randomUUID(),
    email = 'admin@example.com',
    password = randomUUID();
  const { tenant, buyer } = await createTenant(db, slug, email, password);
  await db.transaction(async (tx) => {
    await tx.execute(sql`insert into offers values (${tenant},gen_random_uuid(),'单人数字授权',1290,500,3)`);
    await post(tx, tenant, 'opening', 'inventory', 'equity', 1500n);
    await post(tx, tenant, 'receipt', 'cash', `wallet:${buyer}`, 5000n);
  });
  return { tenant, buyer, slug, email, password };
}
