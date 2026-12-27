import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { enabled, notify } from '../mail/index.ts';

type Actor = { tenant: string; buyer: string };
export const setting = z.strictObject({
  sku: z.uuid(),
  version: z.int().positive().max(2147483646),
  days: z.int().min(0).max(3650),
});
export const preference = z.strictObject({
  hours: z.union([z.literal(0), z.literal(24), z.literal(72), z.literal(168)]).optional(),
  lang: z.enum(['zh-CN', 'zh-TW', 'en', 'ja', 'ko']),
});
export function settings(db: Db, tenant: string) {
  return db.execute(sql`
 SELECT o.sku,o.title,o.version,o.service_days AS days,
 EXISTS(SELECT FROM purchases p WHERE p.tenant=o.tenant AND p.sku=o.sku AND p.kind='card' AND p.state='reserved') AS pending
 FROM offers o WHERE o.tenant=${tenant} AND o.kind='card' ORDER BY o.title,o.sku`);
}
export async function configure(db: Db, a: Actor, input: z.infer<typeof setting>) {
  return db.transaction(async (tx) => {
    const [before] = await tx.execute<{ days: number }>(sql`SELECT service_days AS days FROM offers
 WHERE tenant=${a.tenant} AND sku=${input.sku} AND kind='card' AND version=${input.version} FOR UPDATE`);
    if (!before) return false;
    // 与预留使用同一商品行锁，禁止在买家已付款待领取期间缩短承诺期限。
    const changed = await tx.execute(sql`UPDATE offers SET service_days=${input.days},version=version+1
 WHERE tenant=${a.tenant} AND sku=${input.sku} AND NOT EXISTS (
 SELECT FROM purchases WHERE tenant=${a.tenant} AND sku=${input.sku} AND kind='card' AND state='reserved') RETURNING sku`);
    if (!changed.length) return false;
    await tx.execute(sql`INSERT INTO site_changes(tenant,actor,sku,before_change,after_change)
 VALUES(${a.tenant},${a.buyer},${input.sku},
 jsonb_build_object('serviceDays',${before.days}::int),jsonb_build_object('serviceDays',${input.days}::int))`);
    return true;
  });
}
export async function list(db: Db, a: Actor, page: number) {
  const [pref] = await db.execute<{ lang: string; hours: number }>(
    sql`SELECT notice_hours as hours,seat_lang AS lang FROM accounts WHERE tenant=${a.tenant} AND buyer=${a.buyer}`
  );
  const rows = await db.execute(sql`
 SELECT s.order_id AS id,p.title,s.service_days AS days,s.expires_at AS "expiresAt",
 CASE WHEN r.order_id IS NOT NULL THEN 'revoked' WHEN s.expires_at<=now() THEN 'expired' ELSE 'active' END AS state
 FROM seat_terms s JOIN purchases p ON p.tenant=s.tenant AND p.id=s.order_id
 LEFT JOIN order_reversals r ON r.tenant=s.tenant AND r.order_id=s.order_id
 WHERE s.tenant=${a.tenant} AND p.buyer=${a.buyer} AND p.channel='store'
 ORDER BY s.expires_at DESC,s.order_id LIMIT 21 OFFSET ${page * 20}`);
  return {
    items: rows.slice(0, 20),
    more: rows.length > 20,
    lang: pref.lang,
    hours: pref.hours,
    mail: enabled(),
  };
}
export function setLanguage(db: Db, a: Actor, input: z.infer<typeof preference>) {
  return db.execute(
    sql`UPDATE accounts SET seat_lang=${input.lang},notice_hours=coalesce(${input.hours ?? null}::integer,notice_hours) WHERE tenant=${a.tenant} AND buyer=${a.buyer}`
  );
}
export async function dispatchExpiry(db: Db) {
  if (!enabled()) return;
  await db.transaction(async (tx) => {
    const due = await tx.execute<Actor & { id: string; title: string; expires: string; lang: string }>(sql`
 SELECT s.tenant,s.order_id AS id,p.buyer,p.title,a.seat_lang AS lang,
 to_char(s.expires_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS"Z"') AS expires
 FROM seat_terms s JOIN purchases p ON p.tenant=s.tenant AND p.id=s.order_id
 JOIN accounts a ON a.tenant=p.tenant AND a.buyer=p.buyer
 WHERE s.notified_at IS NULL AND s.expires_at>now() AND s.expires_at<=now()+interval '7 days'
 AND a.notice_hours>0 AND s.expires_at<=now()+least(a.notice_hours,s.service_days*12)*interval '1 hour'
 AND p.channel='store' AND NOT a.suspended
 AND NOT EXISTS(SELECT FROM order_reversals r WHERE r.tenant=s.tenant AND r.order_id=s.order_id)
 ORDER BY s.expires_at,s.tenant,s.order_id LIMIT 12 FOR UPDATE OF s SKIP LOCKED`);
    for (const row of due) {
      const notice = await notify(
        tx,
        row,
        'expiry',
        `${row.title}\n${row.id}\n${row.expires}`,
        row.lang,
        row.expires
      );
      if (notice)
        await tx.execute(
          sql`UPDATE seat_terms SET notice_id=${notice},notified_at=clock_timestamp() WHERE tenant=${row.tenant} AND order_id=${row.id}`
        );
    }
  });
}
