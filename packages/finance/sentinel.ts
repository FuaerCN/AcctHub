import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { inspect } from './reconcile.ts';

/** 各租户采用独立快照及互斥锁。失败不推进水位，也不影响其余租户。 */
export async function runSentinel(db: PostgresJsDatabase) {
  const tenants = await db.execute<{ tenant: string }>(sql`SELECT tenant FROM tenants ORDER BY tenant`);
  let checked = 0;
  let alerts = 0;
  let failures = 0;
  for (const { tenant } of tenants) {
    try {
      const result = await db.transaction(
        async (tx) => {
          const [lock] = await tx.execute<{ ok: boolean }>(
            sql`SELECT pg_try_advisory_xact_lock(hashtextextended(${`sentinel:${tenant}`},0)) AS ok`
          );
          if (!lock.ok) return null;
          const { count, samples } = await inspect(tx, tenant);
          await tx.execute(sql`INSERT INTO finance_status(tenant,checked_at,issues) VALUES(${tenant},transaction_timestamp(),${count})
        ON CONFLICT(tenant) DO UPDATE SET checked_at=excluded.checked_at,issues=excluded.issues`);
          if (count > 0)
            await tx.execute(sql`
        INSERT INTO finance_alerts(tenant,checked_at,issues,samples)
        VALUES(${tenant},transaction_timestamp(),${count},${JSON.stringify(samples)}::jsonb)`);
          return count;
        },
        { isolationLevel: 'repeatable read' }
      );
      if (result !== null) {
        checked++;
        if (result > 0) alerts++;
      }
    } catch {
      failures++;
    }
  }
  if (failures) throw new Error(`有 ${failures} 个租户未完成账本巡检`);
  return { checked, alerts, skipped: tenants.length - checked };
}
