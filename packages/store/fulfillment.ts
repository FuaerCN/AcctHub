import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { MAX_CENTS } from '../money/index.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';

export const limitInput = z.strictObject({
  version: z.int().min(0).max(2147483646),
  minutes: z.int().min(1).max(1440),
  capacity: z.int().min(0).max(1000000),
  hourly: z.int().min(0).max(50000).optional(),
  perIp: z.int().min(0).max(100).optional(),
  perBuyer: z.int().min(0).max(100).optional(),
  units: z.int().min(0).max(1000).optional(),
  alerts: z
    .string()
    .trim()
    .max(500)
    .transform((raw) => [...new Set(raw.split(/[\s,;，；]+/).filter(Boolean))])
    .pipe(z.array(z.email()).max(20))
    .transform((values) => values.join(','))
    .optional(),
  reviewCents: z
    .string()
    .regex(/^(0|[1-9]\d{0,18})$/)
    .pipe(z.string().refine((v) => BigInt(v) <= MAX_CENTS)),
});
type Limit = z.infer<typeof limitInput>;
function lock(tx: Db, tenant: string) {
  return tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`fulfillment:${tenant}`},0))`);
}
export async function configureLimit(db: Db, { tenant, buyer }: Actor, input: Limit) {
  return db.transaction(async (tx) => {
    await lock(tx, tenant);
    const rows =
      await tx.execute(sql`INSERT INTO fulfillment_limits(tenant,version,actor,minutes,capacity,review_cents,hourly,per_ip,per_buyer,units,alerts)
 SELECT ${tenant},${input.version + 1},${buyer},${input.minutes},${input.capacity},${input.reviewCents},coalesce(${input.hourly ?? null}::int,prev.hourly,0),coalesce(${input.perIp ?? null}::int,prev.per_ip,0),coalesce(${input.perBuyer ?? null}::int,prev.per_buyer,0),coalesce(${input.units ?? null}::int,prev.units,0),coalesce(${input.alerts ?? null}::text,prev.alerts,'')
 FROM (select 1) d LEFT JOIN fulfillment_limits prev on prev.tenant=${tenant} and prev.version=${input.version}
 WHERE ${input.version}::integer=(SELECT coalesce(max(version),0) FROM fulfillment_limits WHERE tenant=${tenant})
 RETURNING version`);
    return rows.length === 1;
  });
}
export async function fulfillment(db: Db, tenant: string) {
  const [row] = await db.execute<Limit & { used: number }>(sql`
 SELECT version,minutes,capacity,hourly,per_ip as "perIp",per_buyer as "perBuyer",units,alerts,review_cents::text AS "reviewCents",
 (SELECT count(*)::int FROM purchases p WHERE p.tenant=r.tenant AND p.state='claimed'
 AND p.finished_at>statement_timestamp()-r.minutes*interval '1 minute') AS used
 FROM fulfillment_limits r WHERE tenant=${tenant} ORDER BY version DESC LIMIT 1`);
  return row ?? { version: 0, minutes: 60, capacity: 0, used: 0, reviewCents: '0' };
}

export async function checkLimit(tx: Db, tenant: string, stage: 'reserve' | 'claim') {
  // 预留仅做预检。领取与改限额共用事务锁，拿锁后以新语句快照复核各渠道已交付数。
  if (stage === 'claim') {
    await lock(tx, tenant);
    const [last] = await tx.execute(
      sql`select held from delivery_holds where tenant=${tenant} order by version desc limit 1`
    );
    if (last?.held) throw new Conflict('PAUSED');
  }
  const [full] = await tx.execute(sql`
 SELECT 1 FROM (SELECT minutes,capacity,hourly FROM fulfillment_limits WHERE tenant=${tenant} ORDER BY version DESC LIMIT 1) s CROSS JOIN LATERAL (VALUES(s.minutes,s.capacity),(60,s.hourly)) r(minutes,capacity)
 WHERE r.capacity>0 AND EXISTS(
 SELECT 1 FROM purchases WHERE tenant=${tenant} AND state='claimed'
 AND finished_at>statement_timestamp()-r.minutes*interval '1 minute'
 OFFSET greatest(0,r.capacity-1) LIMIT 1)`);
  if (full) throw new Conflict('FULFILLMENT_LIMIT');
}

export async function flagOrder(tx: Db, tenant: string, id: string, total: bigint) {
  await lock(tx, tenant);
  const rows = await tx.execute(sql`INSERT INTO fulfillment_reviews(tenant,order_id,version)
 SELECT tenant,${id},version FROM (
 SELECT tenant,version,review_cents,units FROM fulfillment_limits WHERE tenant=${tenant} ORDER BY version DESC LIMIT 1
 ) r WHERE units=1 OR (review_cents>0 AND review_cents<=${total.toString()}) RETURNING order_id`);
  return rows.length === 1;
}
export const pendingReview = sql`state='reserved' AND EXISTS(
 SELECT FROM fulfillment_reviews r LEFT JOIN fulfillment_approvals a USING(tenant,order_id)
 WHERE r.tenant=purchases.tenant AND r.order_id=purchases.id AND a.order_id IS NULL)`;
export async function needsReview(tx: Db, tenant: string, id: string) {
  const [row] = await tx.execute(
    sql`SELECT FROM purchases WHERE tenant=${tenant} AND id=${id} AND ${pendingReview}`
  );
  return !!row;
}
export async function deliveryStatus(tx: Db, tenant: string) {
  const [row] = await tx.execute(sql`
 select coalesce((select version from delivery_holds where tenant=${tenant} order by version desc limit 1),0) as version,
 coalesce((select held from delivery_holds where tenant=${tenant} order by version desc limit 1),false) as held,
 (select count(*)::int from purchases where tenant=${tenant} and ${pendingReview}) as reviews,
 count(*) filter(where finished_at>now()-interval '5 minutes')::int as recent,count(*)::int as hourly
 from purchases where tenant=${tenant} and state='claimed' and kind='card' and finished_at>now()-interval '1 hour'`);
  return row;
}
export async function holdDelivery(tx: Db, actor: Actor, version: number, held: boolean, reason: string) {
  await lock(tx, actor.tenant);
  const [row] = await tx.execute(sql`insert into delivery_holds(tenant,version,actor,held,reason)
 select ${actor.tenant},${version + 1},${actor.buyer},${held},${reason}
 where (select coalesce(max(version),0) from delivery_holds where tenant=${actor.tenant})=${version}
 on conflict do nothing returning version`);
  if (!row) throw new Conflict('STALE');
}
export async function reviews(db: Db, { tenant, buyer }: Actor, page: number) {
  const items =
    await db.execute(sql`SELECT p.id,p.title,p.price::text,p.created_at AS created,p.buyer=${buyer} AS own,
 l.review_cents::text AS threshold FROM fulfillment_reviews r
 JOIN fulfillment_limits l ON l.tenant=r.tenant AND l.version=r.version
 JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id
 LEFT JOIN fulfillment_approvals a ON a.tenant=r.tenant AND a.order_id=r.order_id
 WHERE r.tenant=${tenant} AND p.state='reserved' AND a.order_id IS NULL
 ORDER BY r.requested_at,r.order_id LIMIT 21 OFFSET ${page * 20}`);
  return { items: items.slice(0, 20), more: items.length > 20 };
}
export async function approve(db: Db, { tenant, buyer, role }: Actor, id: string, note = '') {
  if (role !== 'admin') return false;
  return db.transaction(async (tx) => {
    const [row] = await tx.execute(sql`SELECT FROM purchases WHERE tenant=${tenant} AND id=${id}
 AND buyer<>${buyer} AND state='reserved' FOR UPDATE`);
    if (!row) return false;
    const rows = await tx.execute(sql`INSERT INTO fulfillment_approvals(tenant,order_id,actor,note)
 SELECT tenant,order_id,${buyer},${note} FROM fulfillment_reviews WHERE tenant=${tenant} AND order_id=${id}
 ON CONFLICT DO NOTHING RETURNING order_id`);
    return rows.length === 1;
  });
}

export function riskEvents(db: Db, tenant: string) {
  return db.execute(sql`select (row_number() over(order by r.requested_at desc,r.order_id))::int as id,
 r.order_id as order_no,p.title as summary,r.requested_at as created_at,a.email as contact_email,coalesce(host(c.source_address),'') as buyer_ip,
 (select count(*)::int from integration_deliveries d where d.tenant=r.tenant and d.scene='risk.review' and d.reference=r.order_id::text and d.status='sent') as mail_alert_count
 from (select tenant,order_id,requested_at from fulfillment_reviews where tenant=${tenant} order by requested_at desc,order_id limit 50) r
 join purchases p on p.tenant=r.tenant and p.id=r.order_id join accounts a on a.tenant=p.tenant and a.buyer=p.buyer
 left join checkouts c on c.tenant=p.tenant and c.buyer=p.buyer and c.request_id=p.request_id order by r.requested_at desc,r.order_id`);
}
