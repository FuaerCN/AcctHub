import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

export type Job = Readonly<{
  tenant: string;
  key: string;
  payload: Record<string, string>;
  generation: number;
}>;

const maxAttempts = 8;

/** 由业务事务调用。相同键只能重放相同内容，不能重新打开终态。 */
export async function enqueue(
  db: PostgresJsDatabase,
  tenant: string,
  key: string,
  payload: Record<string, string>
): Promise<void> {
  const rows = await db.execute(sql`
    INSERT INTO jobs (tenant, job_key, payload)
    VALUES (${tenant}, ${key}, ${JSON.stringify(payload)}::jsonb)
    ON CONFLICT (tenant, job_key) DO UPDATE SET payload = excluded.payload
    WHERE jobs.payload = excluded.payload
    RETURNING job_key
  `);
  if (!rows.length) throw new Error('任务键与已有内容冲突');
}

/** 仅用于可幂等执行的任务。工作进程中断时，下一代可在租约过期后接管。 */
export async function claim(db: PostgresJsDatabase, tenant: string): Promise<Job | undefined> {
  const [job] = await db.execute<Job>(sql`
    WITH exhausted AS (
      SELECT tenant, job_key FROM jobs
      WHERE tenant = ${tenant} AND status = 'leased' AND generation >= ${maxAttempts}
        AND available_at <= statement_timestamp()
      ORDER BY available_at, job_key LIMIT 30 FOR UPDATE SKIP LOCKED
    ), retired AS (
      UPDATE jobs j SET status = 'dead', error_code = 'LEASE_EXPIRED'
      FROM exhausted e WHERE j.tenant = e.tenant AND j.job_key = e.job_key
    ), due AS (
      SELECT tenant, job_key FROM jobs
      WHERE tenant = ${tenant} AND status IN ('ready','leased')
        AND available_at <= statement_timestamp() AND generation < ${maxAttempts}
      ORDER BY available_at, job_key
      LIMIT 1 FOR UPDATE SKIP LOCKED
    ), claimed AS (
      UPDATE jobs j SET
        status = 'leased',
        error_code = CASE WHEN status = 'leased' THEN 'LEASE_EXPIRED' ELSE error_code END,
        generation = generation + 1,
        available_at = clock_timestamp() + interval '60 seconds'
      FROM due WHERE j.tenant = due.tenant AND j.job_key = due.job_key
      RETURNING j.*
    )
    SELECT tenant, job_key AS key, payload, generation FROM claimed WHERE status = 'leased'
  `);
  return job;
}

// 先拿到行锁，再读取实际时间。等待锁的过程中租约可能已经过期。
function lockedLease(job: Job) {
  return sql`WITH lease AS MATERIALIZED (
    SELECT tenant,job_key,available_at FROM jobs
    WHERE tenant=${job.tenant} AND job_key=${job.key}
      AND generation=${job.generation} AND status='leased' FOR UPDATE
  )`;
}
const valid = sql`FROM lease WHERE j.tenant=lease.tenant AND j.job_key=lease.job_key
  AND lease.available_at>clock_timestamp() RETURNING j.job_key`;

export async function complete(db: PostgresJsDatabase, job: Job): Promise<boolean> {
  const rows = await db.execute(sql`
    ${lockedLease(job)} UPDATE jobs j SET status = 'done', error_code = NULL ${valid}
  `);
  return rows.length === 1;
}

/** 不确定外部结果独立隔离，禁止自动重放。仅记录稳定错误码。 */
export async function fail(
  db: PostgresJsDatabase,
  job: Job,
  code: string,
  mode: 'retry' | 'dead' | 'unknown' = 'retry'
): Promise<boolean> {
  const status = mode === 'retry' ? (job.generation >= maxAttempts ? 'dead' : 'ready') : mode;
  const rows = await db.execute(sql`
    ${lockedLease(job)} UPDATE jobs j SET status = ${status}, error_code = ${code},
      available_at = clock_timestamp() + interval '5 seconds' * power(2, generation - 1)
    ${valid}
  `);
  return rows.length === 1;
}
