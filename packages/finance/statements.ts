import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { MAX_CENTS } from '../money/index.ts';

const channel = z.enum(['stripe', 'epay', 'alipay', 'usdt']);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const line = z.strictObject({
  merchant: z.string().regex(/^[A-Za-z0-9_-]{1,80}$/),
  kind: z.enum(['payment', 'refund']),
  receipt: z.string().regex(/^[a-zA-Z0-9_.:-]{1,160}$/),
  cents: z
    .string()
    .regex(/^[1-9]\d{0,18}$/)
    .refine((v) => BigInt(v) <= MAX_CENTS),
});
type Line = z.infer<typeof line>;
const ref = (r: Line) => JSON.stringify([r.merchant, r.kind, r.receipt]);
export const statement = z
  .strictObject({
    tenant: z.uuid(),
    day: z.iso.date().refine((day) => day >= '2000-01-01' && day < new Date().toISOString().slice(0, 10)),
    channel,
    complete: z.literal(true),
    rows: z.array(line).max(10000),
  })
  .refine((v) => new Set(v.rows.map(ref)).size === v.rows.length);
export const sources = {
  stripe: sql`select tenant,merchant,'payment' as kind,payment_id as receipt,cents,paid_at as at from topups where state='paid'
 union all select r.tenant,t.merchant,'refund',r.refund_id,r.cents,r.resolved_at from stripe_returns r join topups t on r.tenant=t.tenant and r.topup=t.id where r.state='succeeded'`,
  usdt: sql`select tenant,network as merchant,'payment' as kind,hash||':'||event_index as receipt,cents,reviewed_at as at from usdt_topups where state='paid'
 union all select tenant,network,'refund',hash||':'||event_index,cents,resolved_at from usdt_returns where state='paid'`,
  alipay: sql`select tenant,merchant,'payment' as kind,trade_no as receipt,cents,paid_at as at from alipay_topups where state='paid'
 union all select tenant,merchant,'refund',refund_id,cents,resolved_at from channel_returns where provider='alipay' and state='succeeded'`,
  epay: sql`select tenant,merchant,'payment' as kind,trade_no as receipt,cents,paid_at as at from epay_topups where state='paid'
 union all select tenant,merchant,'refund',refund_id,cents,resolved_at from channel_returns where provider='epay' and state='succeeded'`,
};
export async function localRows(tx: Db, tenant: string, day: string, channel: keyof typeof sources) {
  const local =
    await tx.execute<Line>(sql`select merchant,kind,receipt,cents::text from (${sources[channel]}) t where tenant=${tenant}
 and at>=${day}::date::timestamp at time zone 'UTC' and at<(${day}::date+1)::timestamp at time zone 'UTC' limit 10001`);
  return local;
}
export function statementDigest(local: Line[], rows: Line[]) {
  const canonical = (items: Line[]) =>
    items.map((r) => JSON.stringify([r.merchant, r.kind, r.receipt, r.cents])).sort();
  const hash = digest(JSON.stringify([canonical(local), canonical(rows)]));
  return hash;
}
export async function compare(db: Db, input: z.infer<typeof statement>, actor: string | null) {
  const { day, tenant, channel, rows } = input;
  return db.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${[day, tenant, channel].join(':')},0))`
    );
    await tx.execute(sql`select pg_advisory_xact_lock_shared(hashtextextended('close:'||${tenant}::text,0))`);
    const local = await localRows(tx, tenant, day, channel);
    if (local.length > 10000) throw new RangeError('单日超过核对上限');
    // 渠道补单、撤回修订和本地迟到入账均需重算。顺序变化不影响对账。
    const hash = statementDigest(local, rows);
    if (!actor) {
      const [prior] = await tx.execute(
        sql`select digest,actor from statement_checks where tenant=${tenant} and day=${day} and channel=${channel} and checked_at>now()-interval '12 hours' order by checked_at desc limit 1`
      );
      if (prior?.actor === null && prior.digest === hash) return;
    }
    const external = new Map(rows.map((r) => [ref(r), r.cents]));
    const issues: { code: string; key: string }[] = [];
    for (const row of local) {
      const key = ref(row),
        v = external.get(key);
      if (v !== row.cents)
        issues.push({ code: v === undefined ? 'local' : 'amount', key: digest(key).slice(0, 16) });
      external.delete(key);
    }
    for (const key of external.keys()) issues.push({ code: 'external', key: digest(key).slice(0, 16) });
    await tx.execute(
      sql`insert into statement_checks(tenant,actor,day,channel,digest,local_count,remote_count,issues,samples) values(${tenant},${actor},${day},${channel},${hash},${local.length},${rows.length},${issues.length},${JSON.stringify(issues.slice(0, 20))}::jsonb)`
    );
    return issues.length;
  });
}
export function recentChecks(db: Db, tenant: string) {
  return db.execute(
    sql`select id,day::text,channel,checked_at as at,local_count as local,remote_count as external,issues,samples from statement_checks where tenant=${tenant} order by checked_at desc limit 30`
  );
}
export async function readStatement(body: ReadableStream<Uint8Array> | null) {
  if (!body) throw new Error();
  const reader = body.getReader(),
    parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.length;
    if (size > 4000000) {
      await reader.cancel();
      throw new Error();
    }
    parts.push(chunk.value);
  }
  return statement.parse(JSON.parse(Buffer.concat(parts).toString('utf8')));
}
export async function pullStatements(db: Db, request: typeof fetch = fetch) {
  const feeds = z
    .array(
      z.strictObject({
        tenant: z.uuid(),
        channel,
        url: z.url().refine((value) => new URL(value).protocol === 'https:'),
        token: z.string().min(1),
      })
    )
    .parse(JSON.parse(process.env.STATEMENT_FEEDS || '[]'));
  const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  let failed = 0;
  for (const feed of feeds) {
    try {
      const url = new URL(feed.url);
      url.searchParams.set('day', day);
      url.searchParams.set('channel', feed.channel);
      const r = await request(url, {
        headers: { Authorization: `Bearer ${feed.token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!r.ok || !r.body) throw new Error();
      const result = await readStatement(r.body);
      if (result.day !== day || result.tenant !== feed.tenant || result.channel !== feed.channel)
        throw new Error();
      await compare(db, result, null);
    } catch {
      failed++;
    }
  }
  if (failed) throw new Error('部分日结单获取失败');
}
