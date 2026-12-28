import { createHash } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { formAnswers } from '../contracts/forms.ts';
import { lockRequest } from '../store/checkout.ts';
import { captureForm } from '../store/forms.ts';
import { type Actor, buy, Conflict, finish } from '../store/index.ts';
import { readObject } from './files.ts';

const uuid = z.uuid().toLowerCase();
const sha = z.string().regex(/^[a-f0-9]{64}$/);
export const rule = z
  .strictObject({
    sku: uuid,
    revision: z.int().min(0).max(2147483646),
    days: z.int().min(0).max(3650),
    devices: z.int().min(0).max(100),
    guide: z.string().trim().max(2000),
    filename: z
      .string()
      .trim()
      .max(120)
      .regex(/^[\p{L}\p{N}_. ()-]+$/u)
      .refine((v) => !/^\./.test(v))
      .nullable(),
    digest: sha.nullable(),
    downloads: z.int().min(0).max(1000),
    downloadDays: z.int().min(0).max(3650),
    updates: z.boolean(),
  })
  .refine((v) =>
    v.filename !== null
      ? v.digest !== null && v.downloads > 0
      : v.digest === null && !v.downloads && !v.downloadDays && !v.updates
  );
export const favorite = z.strictObject({ sku: uuid, enabled: z.boolean() });
export const renewal = z.strictObject({
  form: formAnswers.optional(),
  requestId: uuid,
  expectedCents: z.string().regex(/^[1-9]\d{0,18}$/),
  revision: z.int().positive(),
});
export const renewalBatch = z
  .array(renewal.omit({ form: true }).extend({ id: uuid }))
  .min(2)
  .max(10)
  .refine(
    (rows) =>
      new Set(rows.map((r) => r.id)).size === rows.length &&
      new Set(rows.map((r) => r.requestId)).size === rows.length
  );
const device = z.string().trim().min(1).max(160);
export const operation = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('activate'), device, label: z.string().trim().min(1).max(64) }),
  z.strictObject({ action: z.literal('verify'), device }),
  z.strictObject({ action: z.literal('detach'), fingerprint: sha }),
]);
export const query = z.object({
  page: z.coerce.number().int().min(0).max(100000).default(0),
  q: z.string().trim().max(120).default(''),
  filter: z
    .enum(['all', 'card', 'license', 'subscription', 'download', 'due', 'expired', 'revoked'])
    .default('all'),
});

export function settings(db: Db, tenant: string) {
  return db.execute(sql`SELECT o.sku,o.title,o.kind,coalesce(r.revision,0) AS revision,
    coalesce(r.days,0) AS days,coalesce(r.devices,0) AS devices,coalesce(r.guide,'') AS guide,
    r.filename,r.digest,coalesce(r.downloads,0) AS downloads,coalesce(r.download_days,0) AS "downloadDays",
    coalesce(r.updates,false) AS updates
    FROM offers o LEFT JOIN LATERAL(SELECT * FROM asset_rules WHERE tenant=o.tenant AND sku=o.sku
      ORDER BY revision DESC LIMIT 1) r ON true WHERE o.tenant=${tenant} ORDER BY o.title,o.sku`);
}

export async function configure(db: Db, { tenant, buyer }: Actor, input: z.infer<typeof rule>) {
  if (input.digest) await readObject(tenant, input.digest);
  return db.transaction(async (tx) => {
    const [offer] = await tx.execute<{ kind: string }>(
      sql`SELECT kind FROM offers WHERE tenant=${tenant} AND sku=${input.sku} FOR UPDATE`
    );
    if (!offer) throw new Conflict('NOT_FOUND');
    if (offer.kind === 'card' && (input.devices || input.days)) throw new Conflict('INVALID');
    const inserted =
      await tx.execute(sql`INSERT INTO asset_rules(tenant,sku,revision,actor,days,devices,guide,filename,digest,downloads,download_days,updates)
      SELECT ${tenant},${input.sku},${input.revision + 1},${buyer},${input.days},${input.devices},${input.guide},
      ${input.filename},${input.digest},${input.downloads},${input.downloadDays},${input.updates}
      WHERE ${input.revision}::int=coalesce((SELECT max(revision) FROM asset_rules WHERE tenant=${tenant} AND sku=${input.sku}),0)
      RETURNING revision`);
    if (!inserted.length) throw new Conflict('STALE');
  });
}

export async function setFavorite(db: Db, { tenant, buyer }: Actor, input: z.infer<typeof favorite>) {
  if (!input.enabled) {
    await db.execute(
      sql`DELETE FROM asset_favorites WHERE tenant=${tenant} AND buyer=${buyer} AND sku=${input.sku}`
    );
    return;
  }
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`favorite:${tenant}:${buyer}`},0))`);
    const [status] = await tx.execute<{ total: number; exists: boolean }>(sql`SELECT count(*)::int AS total,
      coalesce(bool_or(sku=${input.sku}),false) AS exists FROM asset_favorites WHERE tenant=${tenant} AND buyer=${buyer}`);
    if (status.exists) return;
    if (status.total >= 200) throw new Conflict('CONFLICT');
    const rows = await tx.execute(sql`INSERT INTO asset_favorites(tenant,buyer,sku)
      SELECT tenant,${buyer},sku FROM offers WHERE tenant=${tenant} AND sku=${input.sku} AND published AND NOT restricted
      RETURNING sku`);
    if (!rows.length) throw new Conflict('NOT_FOUND');
  });
}

export async function favorites(db: Db, { tenant, buyer }: Actor) {
  const rows = await db.execute<{
    sku: string;
  }>(sql`SELECT sku FROM asset_favorites WHERE tenant=${tenant} AND buyer=${buyer}
    ORDER BY created_at DESC,sku LIMIT 200`);
  return rows.map((f) => f.sku);
}
export async function shelf(db: Db, { tenant, buyer }: Actor, { page, q, filter }: z.infer<typeof query>) {
  const items = await db.execute(sql`
    WITH selected AS (
      SELECT p.id,p.sku,p.title,p.kind,p.finished_at AS acquired,p.asset_revision,
       s.expires_at AS "expiresAt",p.tenant,
       CASE WHEN x.order_id IS NOT NULL THEN 'revoked' WHEN s.expires_at<=now() THEN 'expired'
        WHEN s.expires_at<=now()+interval '7 days' THEN 'due' ELSE 'active' END AS state,
       r.filename,r.guide,r.downloads,coalesce(r.devices,0) AS capacity,coalesce(r.days,0) AS days,
       r.updates,CASE WHEN r.download_days>0 THEN p.finished_at+r.download_days*interval '24 hours' END AS "downloadUntil"
      FROM purchases p LEFT JOIN asset_rules r ON r.tenant=p.tenant AND r.sku=p.sku AND r.revision=p.asset_revision
      LEFT JOIN order_reversals x ON x.tenant=p.tenant AND x.order_id=p.id
      LEFT JOIN seat_terms s ON s.tenant=p.tenant AND s.order_id=p.id
      WHERE p.tenant=${tenant} AND p.buyer=${buyer} AND p.channel='store' AND p.state='claimed'
       AND NOT EXISTS(SELECT FROM asset_renewals n WHERE n.tenant=p.tenant AND n.order_id=p.id)
       AND (strpos(lower(p.title),lower(${q}))>0 OR strpos(p.id::text,lower(${q}))>0)
    ), batch AS (
      SELECT * FROM selected WHERE ${filter}='all' OR kind=${filter} OR state=${filter}
       OR (${filter}='subscription' AND "expiresAt" IS NOT NULL) OR (${filter}='download' AND filename IS NOT NULL)
      ORDER BY CASE WHEN ${filter}='due' THEN "expiresAt" END,acquired DESC,id DESC LIMIT 21 OFFSET ${page * 20}
    )
    SELECT b.id,b.sku,b.title,b.kind,b.acquired,b."expiresAt",b.state,b.guide,b.capacity,b.days,
      CASE WHEN b.days>0 AND b.state<>'revoked' THEN current_rule.days ELSE 0 END AS "renewDays",
      current_rule.revision AS "renewRevision",f.filename,f.digest,b."downloadUntil",b.downloads,
      (SELECT count(*)::int FROM asset_downloads d WHERE d.tenant=b.tenant AND d.order_id=b.id) AS used,
      coalesce((SELECT jsonb_agg(jsonb_build_object('fingerprint',v.fingerprint,'label',v.label,'at',v.activated_at) ORDER BY v.activated_at)
        FROM asset_devices v WHERE v.tenant=b.tenant AND v.order_id=b.id),'[]') AS devices,
      coalesce((SELECT jsonb_agg(to_jsonb(history) ORDER BY history.at DESC) FROM (
        SELECT p.id,p.created_at AS at,CASE WHEN x.order_id IS NULL THEN p.state ELSE 'revoked' END AS state,
          r.days,p.price::text FROM asset_renewals n JOIN purchases p ON p.tenant=n.tenant AND p.id=n.order_id
          JOIN asset_rules r ON r.tenant=p.tenant AND r.sku=p.sku AND r.revision=p.asset_revision
          LEFT JOIN order_reversals x ON x.tenant=p.tenant AND x.order_id=p.id
          WHERE n.tenant=b.tenant AND n.source=b.id ORDER BY p.created_at DESC LIMIT 10) history),'[]') AS renewals
    FROM batch b LEFT JOIN LATERAL(SELECT days,revision FROM asset_rules
      WHERE tenant=b.tenant AND sku=b.sku ORDER BY revision DESC LIMIT 1) current_rule ON true
    LEFT JOIN LATERAL(SELECT filename,digest FROM asset_rules WHERE tenant=b.tenant AND sku=b.sku AND filename IS NOT NULL
        AND b.filename IS NOT NULL AND (revision=b.asset_revision OR (b.updates AND revision>b.asset_revision))
        ORDER BY revision DESC LIMIT 1) f ON true
    ORDER BY CASE WHEN ${filter}='due' THEN b."expiresAt" END,b.acquired DESC,b.id DESC`);
  return { items: items.slice(0, 20), more: items.length > 20 };
}

export async function renew(db: Db, a: Actor, id: string, input: z.infer<typeof renewal>) {
  const { tenant, buyer } = a;
  return db.transaction(async (tx) => {
    await lockRequest(tx, a, input.requestId);
    const [prior] = await tx.execute<{
      id: string;
      source: string;
      sku: string;
      price: string;
      revision: number;
      state: string;
    }>(sql`
      SELECT p.id,p.sku,n.source,p.price::text,p.asset_revision AS revision,
      CASE WHEN x.order_id IS NULL THEN p.state ELSE 'revoked' END AS state FROM purchases p
      LEFT JOIN asset_renewals n ON n.tenant=p.tenant AND n.order_id=p.id
      LEFT JOIN order_reversals x ON x.tenant=p.tenant AND x.order_id=p.id
      WHERE p.tenant=${tenant} AND p.buyer=${buyer} AND p.request_id=${input.requestId}`);
    if (prior) {
      if (prior.source !== id || prior.price !== input.expectedCents || prior.revision !== input.revision)
        throw new Conflict('REQUEST_CHANGED');
      if (input.form) await captureForm(tx, a, { ...input, sku: prior.sku }, true);
      return { id: prior.id, state: prior.state };
    }
    if (
      (
        await tx.execute(
          sql`SELECT FROM checkouts WHERE tenant=${tenant} AND buyer=${buyer} AND request_id=${input.requestId}`
        )
      ).length
    )
      throw new Conflict('REQUEST_CHANGED');
    const [source] = await tx.execute<{ sku: string }>(sql`SELECT p.sku FROM purchases p JOIN seat_terms t
      ON p.tenant=t.tenant AND p.id=t.order_id WHERE p.tenant=${tenant} AND p.buyer=${buyer} AND p.id=${id}
      AND p.kind='license' AND p.state='claimed' AND p.channel='store' FOR UPDATE OF p`);
    if (!source) throw new Conflict('NOT_FOUND');
    if (
      (
        await tx.execute(
          sql`SELECT FROM partial_refunds WHERE tenant=${tenant} AND order_id=${id} AND state='pending'`
        )
      ).length
    )
      throw new Conflict('ORDER_FINAL');
    if ((await tx.execute(sql`SELECT FROM order_reversals WHERE tenant=${tenant} AND order_id=${id}`)).length)
      throw new Conflict('ORDER_FINAL');
    await tx.execute(sql`SELECT FROM offers WHERE tenant=${tenant} AND sku=${source.sku} FOR UPDATE`);
    const [latest] = await tx.execute<{
      revision: number;
      days: number;
    }>(sql`SELECT revision,days FROM asset_rules
      WHERE tenant=${tenant} AND sku=${source.sku} ORDER BY revision DESC LIMIT 1`);
    if (!latest?.days || latest.revision !== input.revision) throw new Conflict('STALE');
    // 续费需先绑定原订单，再在同一事务内领取并延长原期限。
    const order = await buy(tx, a, {
      renewal: true,
      form: input.form,
      sku: source.sku,
      requestId: input.requestId,
      expectedCents: input.expectedCents,
    });
    await tx.execute(
      sql`INSERT INTO asset_renewals(tenant,source,order_id) VALUES(${tenant},${id},${order.id})`
    );
    if (order.reviewPending) return { id: order.id, state: 'reserved' };
    const claimed = await finish(tx, a, order.id, 'claimed');
    if (!claimed) throw new Conflict('NOT_FOUND');
    return { id: order.id, state: claimed.state };
  });
}

// 统一加锁顺序。任一项价格或版本失效时，外层事务撤销整批续费。
export function renewBatch(db: Db, actor: Actor, rows: z.infer<typeof renewalBatch>) {
  return db.transaction(async (tx) => {
    const result = [];
    for (const { id, ...cmd } of [...rows].sort((a, b) => a.id.localeCompare(b.id))) {
      result.push(await renew(tx, actor, id, cmd));
    }
    return result;
  });
}
export async function license(
  db: Db,
  { tenant, buyer }: Actor,
  id: string,
  input: z.infer<typeof operation>
) {
  const fingerprint =
    input.action === 'detach'
      ? input.fingerprint
      : createHash('sha256')
          .update(JSON.stringify([tenant, id, input.device]))
          .digest('hex');
  return db.transaction(async (tx) => {
    const [grant] = await tx.execute<{ devices: number }>(sql`SELECT r.devices FROM purchases p
      JOIN asset_rules r ON r.tenant=p.tenant AND r.sku=p.sku AND r.revision=p.asset_revision
      WHERE p.tenant=${tenant} AND p.buyer=${buyer} AND p.id=${id} AND p.kind='license'
        AND p.channel='store' AND p.state='claimed' AND r.devices>0
        AND NOT EXISTS(SELECT FROM asset_renewals n WHERE n.tenant=p.tenant AND n.order_id=p.id)
      FOR UPDATE OF p`);
    if (!grant) throw new Conflict('NOT_FOUND');
    if (input.action === 'detach') {
      await tx.execute(
        sql`DELETE FROM asset_devices WHERE tenant=${tenant} AND order_id=${id} AND fingerprint=${fingerprint}`
      );
      return { active: false };
    }
    const [info] = await tx.execute<{ valid: boolean; bound: boolean; count: number }>(sql`SELECT
      NOT EXISTS(SELECT FROM order_reversals WHERE tenant=${tenant} AND order_id=${id})
      AND NOT EXISTS(SELECT FROM seat_terms WHERE tenant=${tenant} AND order_id=${id} AND expires_at<=clock_timestamp()) AS valid,
      coalesce(bool_or(fingerprint=${fingerprint}),false) AS bound,count(*)::int AS count
      FROM asset_devices WHERE tenant=${tenant} AND order_id=${id}`);
    if (input.action === 'verify' || info.bound) return { active: info.valid && info.bound };
    if (!info.valid) throw new Conflict('ORDER_FINAL');
    if (info.count >= grant.devices) throw new Conflict('CONFLICT');
    await tx.execute(
      sql`INSERT INTO asset_devices(tenant,order_id,fingerprint,label) VALUES(${tenant},${id},${fingerprint},${input.label})`
    );
    return { active: true };
  });
}
