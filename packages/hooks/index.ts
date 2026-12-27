import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

const receiver = z.strictObject({
  tenant: z.uuid().lowercase(),
  url: z.url({ protocol: /^https$/ }).refine((value) => {
    const u = new URL(value);
    return (
      !u.username &&
      !u.password &&
      !u.hash &&
      !u.search &&
      u.hostname.includes('.') &&
      !isIP(u.hostname) &&
      !u.hostname.startsWith('[') &&
      !u.hostname.endsWith('.') &&
      u.href === value
    );
  }),
  secret: z
    .string()
    .regex(/^[a-f0-9]{64}$/i)
    .toLowerCase(),
  since: z.iso.datetime(),
});
type Receiver = z.infer<typeof receiver>;
export function receivers() {
  try {
    const rows = z.array(receiver).parse(JSON.parse(process.env.STORE_HOOKS || '[]'));
    for (const key of ['tenant', 'secret', 'url'] as const)
      if (new Set(rows.map((r) => r[key])).size !== rows.length) throw new Error();
    return rows;
  } catch {
    throw new Error('商户回调配置无效');
  }
}

type Event = {
  id: string;
  orderId: string;
  state: string;
  occurredAt: string;
  generation: number;
  attempts: number;
};
async function claim(db: Db, r: Receiver) {
  return db.execute<Event>(sql`
 WITH expired AS (
 UPDATE hook_deliveries SET status='dead',http_status=NULL WHERE tenant=${r.tenant}
 AND status='leased' AND due_at<=now() AND attempts=6
 ), due AS (
 SELECT id FROM hook_deliveries WHERE tenant=${r.tenant} AND occurred_at>=${r.since}::timestamptz
 AND status IN ('ready','leased') AND attempts<6 AND due_at<=now()
 ORDER BY due_at,id LIMIT 4 FOR UPDATE SKIP LOCKED
 )
 UPDATE hook_deliveries h SET status='leased',generation=generation+1, attempts=attempts+1,
 due_at=clock_timestamp()+interval '45 seconds',http_status=NULL
 FROM due WHERE h.id=due.id RETURNING h.id,h.order_id AS "orderId",h.state,
 to_char(h.occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "occurredAt",h.generation,h.attempts`);
}
async function deliver(db: Db, r: Receiver, event: Event) {
  const { id, orderId, state, occurredAt } = event;
  const body = JSON.stringify({ id, orderId, state, occurredAt });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', Buffer.from(r.secret, 'hex'))
    .update(`${timestamp}.${body}`)
    .digest('hex');
  let status: null | number = null;
  try {
    const response = await fetch(r.url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(6000),
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': id,
        'X-AcctHub-Timestamp': timestamp,
        'X-AcctHub-Signature': `v1=${signature}`,
      },
      body,
    });
    status = response.status;
    await response.body?.cancel();
  } catch {
    // 超时或拒绝重定向均用原事件标识重试，不记录收件端响应和请求地址。
  }
  const sent = status !== null && status >= 200 && status < 300;
  const result = sent ? 'sent' : event.attempts >= 6 ? 'dead' : 'ready';
  await db.execute(sql`UPDATE hook_deliveries SET status=${result},http_status=${status},
 due_at=clock_timestamp()+interval '15 seconds'*power(2,attempts-1)
 WHERE tenant=${r.tenant} AND id=${id} AND status='leased' AND generation=${event.generation}
 AND due_at>clock_timestamp()`);
}
export async function dispatchHooks(db: Db) {
  const targets = receivers();
  // 最多四个租户同时执行，单个慢端点不会占用数据库事务。
  const work = targets.values();
  const results = await Promise.allSettled(
    Array.from({ length: Math.min(4, targets.length) }, async () => {
      for (const target of work) {
        const batch = await claim(db, target);
        await Promise.all(batch.map((event) => deliver(db, target, event)));
      }
    })
  );
  if (results.some((row) => row.status === 'rejected')) throw new Error('回调调度异常');
}
export async function deliveries(db: Db, tenant: string, page: number) {
  return db.execute(sql`SELECT id,order_id AS "orderId",state,status,generation,http_status AS "httpStatus",
 occurred_at AS "occurredAt" FROM hook_deliveries WHERE tenant=${tenant} AND generation>0
 ORDER BY occurred_at DESC,id LIMIT 21 OFFSET ${page * 20}`);
}
export async function retry(db: Db, a: { tenant: string; buyer: string }, id: string, generation: number) {
  const rows = await db.execute(sql`
 WITH replay AS (
 UPDATE hook_deliveries SET status='ready',attempts=0,due_at=clock_timestamp(),http_status=NULL
 WHERE tenant=${a.tenant} AND id=${id} AND generation=${generation} AND status='dead'
 RETURNING tenant,id,generation)
 INSERT INTO hook_retries(tenant,id,generation,actor)
 SELECT tenant,id,generation,${a.buyer} FROM replay RETURNING id`);
  return rows.length === 1;
}
