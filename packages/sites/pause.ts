import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

export const pauseCommand = z.strictObject({
  paused: z.boolean(),
  version: z.int().nonnegative(),
  reason: z.string().trim().min(1).max(240),
});
export async function trading(db: Db, tenant: string) {
  const [row] = await db.execute(sql`select paused,pause_version as version,
 (select reason from pause_log l where l.tenant=t.tenant and l.version=t.pause_version) as reason
 from tenants t where tenant=${tenant}`);
  return row;
}
export async function changeTrading(
  db: Db,
  { tenant, buyer }: { tenant: string; buyer: string },
  cmd: z.infer<typeof pauseCommand>
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute(sql`update tenants set paused=${cmd.paused},pause_version=pause_version+1
 where tenant=${tenant} and pause_version=${cmd.version} and paused<>${cmd.paused} returning pause_version`);
    if (!row) return false;
    await tx.execute(sql`insert into pause_log(tenant,buyer,version,paused,reason) values
 (${tenant},${buyer},${cmd.version + 1},${cmd.paused},${cmd.reason})`);
    return true;
  });
}
