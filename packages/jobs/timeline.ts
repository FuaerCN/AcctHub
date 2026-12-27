import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { claim, complete, fail } from './index.ts';

const event = z.object({
  orderId: z.guid(),
  state: z.enum(['reserved', 'claimed', 'refunded']),
});

/** 每轮每个有到期任务的租户只取一项，积压租户不会长期占据全部处理机会。 */
export async function dueTenants(db: PostgresJsDatabase) {
  const rows = await db.execute<{ tenant: string }>(sql`
    SELECT DISTINCT tenant FROM jobs
    WHERE status IN ('ready','leased') AND available_at <= statement_timestamp()
    ORDER BY tenant
  `);
  return rows.map((row) => row.tenant);
}

export async function processNext(db: PostgresJsDatabase, tenant: string) {
  const job = await claim(db, tenant);
  if (!job) return 'empty';
  const parsed = event.safeParse(job.payload);
  if (
    !parsed.success ||
    job.key !== `${parsed.data.state}:${parsed.data.orderId}` ||
    !z.guid().safeParse(tenant).success
  ) {
    return (await fail(db, job, 'INVALID_EVENT', 'dead')) ? 'dead' : 'stale';
  }

  const { orderId, state } = parsed.data;
  try {
    return await db.transaction(async (tx) => {
      // 已进入终态的订单仍可补记预留；终态事件必须与真实订单一致。
      const rows = await tx.execute(sql`
        INSERT INTO purchase_timeline (tenant, order_id, state, occurred_at)
        SELECT tenant, id, ${state}, CASE WHEN ${state}::text = 'reserved' THEN created_at ELSE finished_at END
        FROM purchases WHERE tenant = ${tenant} AND id = ${orderId}
          AND (${state}::text = 'reserved' OR state = ${state})
        ON CONFLICT (tenant, order_id, state) DO UPDATE SET occurred_at = excluded.occurred_at
        RETURNING order_id
      `);
      if (!rows.length) return (await fail(tx, job, 'ORDER_MISMATCH', 'dead')) ? 'dead' : 'stale';
      if (!(await complete(tx, job))) throw new Error('任务租约失效，撤销时间线写入');
      return 'done';
    });
  } catch {
    return (await fail(db, job, 'TIMELINE_WRITE')) ? 'failed' : 'stale';
  }
}
