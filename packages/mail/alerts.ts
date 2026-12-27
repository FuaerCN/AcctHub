import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { enabled, notify } from './index.ts';
export async function queueAlerts(db: Db, tenant?: string) {
  if (!enabled()) return 0;
  return db.transaction(async (tx) => {
    const rows = await tx.execute<{ id: string; tenant: string; topic: string; at: string }>(sql`
 select id,tenant,topic,to_char(created_at at time zone 'UTC','YYYY-MM-DD HH24:MI:SS') as at from operator_notices
 where queued_at is null and (${tenant ?? null}::uuid is null or tenant=${tenant ?? null}) and exists(select 1 from accounts a where a.tenant=operator_notices.tenant and a.role='admin') order by created_at,id limit 20 for update skip locked`);
    for (const row of rows) {
      const admins = await tx.execute<{ buyer: string }>(
        sql`select buyer from accounts where tenant=${row.tenant} and role='admin' and not suspended`
      );
      if (!admins.length) continue;
      for (const { buyer } of admins) {
        const sent = await notify(
          tx,
          { tenant: row.tenant, buyer },
          'alert',
          `${row.topic} · ${row.at} UTC`,
          process.env.STORE_ALERT_LANG
        );
        if (!sent) throw new Error('告警邮箱未配置');
      }
      await tx.execute(sql`update operator_notices set queued_at=clock_timestamp() where id=${row.id}`);
    }
    return rows.length;
  });
}
