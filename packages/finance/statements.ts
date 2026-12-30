import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { stripeActivity, stripeMerchant } from '../contracts/stripe-activity.ts';
import { MAX_CENTS } from '../money/index.ts';

const channel = z.enum(['stripe', 'epay', 'alipay', 'usdt']);
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const line = z.strictObject({
  fee: z
    .string()
    .regex(/^(0|[1-9]\d{0,17})$/)
    .optional(),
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
  stripe: sql`select tenant,merchant,'payment' as kind,payment_id as receipt,cents,paid_at as at,id as topup from topups where state='paid'
 union all select r.tenant,t.merchant,'refund',r.refund_id,r.cents,r.resolved_at,r.topup from stripe_returns r join topups t on r.tenant=t.tenant and r.topup=t.id where r.state='succeeded' 
 union all select r.tenant,t.merchant,'refund',r.receipt,r.channel,r.resolved_at,t.id
 from partial_refunds r join checkout_payments p on p.tenant=r.tenant and p.request_id=r.payment and p.provider='stripe'
 join topups t on t.tenant=p.tenant and t.id=p.receipt_id
 where r.state='succeeded' and r.channel>0`,
  usdt: sql`select tenant,network as merchant,'payment' as kind,hash||':'||event_index as receipt,cents,reviewed_at as at,id as topup from usdt_topups where state='paid'
 union all select tenant,network,'refund',hash||':'||event_index,cents,resolved_at,topup from usdt_returns where state='paid'`,
  alipay: sql`select tenant,merchant,'payment' as kind,trade_no as receipt,cents,paid_at as at,id as topup from alipay_topups where state='paid'
 union all select tenant,merchant,'refund',refund_id,cents,resolved_at,topup from channel_returns where provider='alipay' and state='succeeded' 
 union all select r.tenant,t.merchant,'refund',r.receipt,r.channel,r.resolved_at,t.id
 from partial_refunds r join checkout_payments p on p.tenant=r.tenant and p.request_id=r.payment and p.provider='alipay'
 join alipay_topups t on t.tenant=p.tenant and t.id=p.receipt_id
 where r.state='succeeded' and r.channel>0`,
  epay: sql`select tenant,merchant,'payment' as kind,trade_no as receipt,cents,paid_at as at,id as topup from epay_topups where state='paid'
 union all select tenant,merchant,'refund',refund_id,cents,resolved_at,topup from channel_returns where provider='epay' and state='succeeded' 
 union all select r.tenant,t.merchant,'refund',r.receipt,r.channel,r.resolved_at,t.id
 from partial_refunds r join checkout_payments p on p.tenant=r.tenant and p.request_id=r.payment and p.provider='epay'
 join epay_topups t on t.tenant=p.tenant and t.id=p.receipt_id
 where r.state='succeeded' and r.channel>0`,
};
export async function localRows(tx: Db, tenant: string, day: string, channel: keyof typeof sources) {
  const local = await tx.execute<
    Line & { topup: string }
  >(sql`select merchant,kind,receipt,cents::text,topup from (${sources[channel]}) t where tenant=${tenant}
 and at>=${day}::date::timestamp at time zone 'UTC' and at<(${day}::date+1)::timestamp at time zone 'UTC' limit 10001`);
  const saved = await tx.execute<{ reference: string; cents: string }>(
    sql`select reference,cents::text from processing_fees where tenant=${tenant} and channel=${channel} and reference in(select jsonb_array_elements_text(${JSON.stringify(local.map((r) => digest(ref(r))))}::jsonb))`
  );
  const byRef = new Map(saved.map((r) => [r.reference, r.cents]));
  return local.map((r) => ({ ...r, fee: byRef.get(digest(ref(r))) }));
}
export function statementDigest(local: Line[], rows: Line[]) {
  const canonical = (items: Line[]) =>
    items
      .map((r) =>
        JSON.stringify([r.merchant, r.kind, r.receipt, r.cents, ...(r.fee === undefined ? [] : [r.fee])])
      )
      .sort();
  // 分侧排序、逐行写入，保留既有摘要的 JSON 字节序。
  const hash = createHash('sha256');
  function append(items: Line[]) {
    hash.update('[');
    for (const [index, value] of canonical(items).entries()) {
      if (index) hash.update(',');
      hash.update(JSON.stringify(value));
    }
    hash.update(']');
  }
  hash.update('[');
  append(local);
  hash.update(',');
  append(rows);
  return hash.update(']').digest('hex');
}
function differences(local: Line[], rows: Line[]) {
  if (local.length > 10000) throw new RangeError('单日超过核对上限');
  const external = new Map(rows.map((r) => [ref(r), r]));
  const issues: {
    code: 'local' | 'external' | 'amount' | 'fee';
    key: string;
    local: string | null;
    external: string | null;
  }[] = [];
  let count = 0;
  function add(code: (typeof issues)[number]['code'], key: string, a: string | null, b: string | null) {
    count++;
    if (issues.length < 20) issues.push({ code, key: digest(key).slice(0, 16), local: a, external: b });
  }
  for (const row of local) {
    const key = ref(row),
      other = external.get(key);
    if (!other) add('local', key, row.cents, null);
    else {
      if (other.cents !== row.cents) add('amount', key, row.cents, other.cents);
      if (other.fee !== undefined && row.fee !== undefined && other.fee !== row.fee)
        add('fee', key, row.fee, other.fee);
    }
    external.delete(key);
  }
  for (const [key, row] of external) add('external', key, null, row.cents);
  return { count, issues };
}

export async function previewStatement(db: Db, input: z.infer<typeof statement>) {
  return db.transaction(
    async (tx) => {
      const local = await localRows(tx, input.tenant, input.day, input.channel);
      const { count, issues } = differences(local, input.rows);
      return { local: local.length, external: input.rows.length, issues: count, samples: issues };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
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
    const reported = new Map(rows.map((r) => [ref(r), r.fee]));
    const booked = new Map(local.map((r) => [ref(r), r]));
    const hash = statementDigest(
      local.map((r) => ({ ...r, fee: r.fee ?? reported.get(ref(r)) })),
      rows.map((r) => ({ ...r, fee: r.fee ?? booked.get(ref(r))?.fee }))
    );
    if (!actor) {
      const [prior] = await tx.execute(
        sql`select digest,actor from statement_checks where tenant=${tenant} and day=${day} and channel=${channel} and checked_at>now()-interval '12 hours' order by checked_at desc limit 1`
      );
      if (prior?.actor === null && prior.digest === hash) return;
    }
    const { count, issues } = differences(local, rows);
    if (!count) {
      const fees = rows
        .filter((r) => r.fee !== undefined)
        .map((r) => ({
          reference: digest(ref(r)),
          topup: booked.get(ref(r))?.topup,
          kind: r.kind,
          cents: r.fee,
        }));
      if (fees.length) {
        const values = sql`select * from jsonb_to_recordset(${JSON.stringify(fees)}::jsonb) as f(reference text,topup uuid,kind text,cents bigint)`;
        await tx.execute(
          sql`insert into processing_fees(tenant,channel,reference,topup,kind,cents) select ${tenant},${channel},reference,topup,kind,cents from (${values}) x order by reference on conflict do nothing`
        );
        const conflicts = await tx.execute(
          sql`select 1 from processing_fees p join (${values}) x using(reference) where p.tenant=${tenant} and p.channel=${channel} and p.cents<>x.cents limit 1`
        );
        if (conflicts.length) throw new RangeError('手续费发生变化，请重新核对');
      }
    }
    await tx.execute(
      sql`insert into statement_checks(tenant,actor,day,channel,digest,local_count,remote_count,issues,samples) values(${tenant},${actor},${day},${channel},${hash},${local.length},${rows.length},${count},${JSON.stringify(issues)}::jsonb)`
    );
    return count;
  });
}
export function recentChecks(db: Db, tenant: string) {
  return db.execute(
    sql`select id,day::text,channel,checked_at as at,local_count as local,remote_count as external,issues,samples from statement_checks where tenant=${tenant} order by checked_at desc limit 30`
  );
}
export async function readStatement(
  body: ReadableStream<Uint8Array> | null,
  csv?: { tenant: string; merchant: string }
) {
  if (!body) throw new Error();
  const reader = body.getReader();
  const limit = 4_000_000;
  let bytes = Buffer.alloc(0),
    size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const end = size + value.length;
      if (end > limit) {
        await reader.cancel();
        throw new RangeError('对账单超过字节上限');
      }
      if (end > bytes.length) {
        const next = Buffer.alloc(Math.min(limit, Math.max(end, 8192, bytes.length * 2)));
        bytes.copy(next, 0, 0, size);
        bytes = next;
      }
      bytes.set(value, size);
      size = end;
    }
  } finally {
    reader.releaseLock();
  }
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, size));
  return statement.parse(csv ? stripeActivity(text, csv.tenant, csv.merchant) : JSON.parse(text));
}
export async function pullStatements(db: Db, request: typeof fetch = fetch) {
  const feeds = z
    .array(
      z
        .strictObject({
          tenant: z.uuid(),
          channel,
          url: z.url().refine((value) => new URL(value).protocol === 'https:'),
          token: z.string().min(1),
          stripeActivityMerchant: stripeMerchant.optional(),
        })
        .refine((f) => !f.stripeActivityMerchant || f.channel === 'stripe')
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
      const result = await readStatement(
        r.body,
        feed.stripeActivityMerchant
          ? { tenant: feed.tenant, merchant: feed.stripeActivityMerchant }
          : undefined
      );
      if (result.day !== day || result.tenant !== feed.tenant || result.channel !== feed.channel)
        throw new Error();
      await compare(db, result, null);
    } catch {
      failed++;
    }
  }
  if (failed) throw new Error('部分日结单获取失败');
}
