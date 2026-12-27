import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { Conflict } from './conflict.ts';

export function ring() {
  try {
    const raw = process.env.STORE_CARD_KEYS_FILE
      ? readFileSync(process.env.STORE_CARD_KEYS_FILE, 'utf8')
      : process.env.STORE_CARD_KEYS;
    const parsed = z
      .record(z.string().regex(/^[1-9]\d{0,8}$/), z.string().regex(/^[0-9a-f]{64}$/i))
      .parse(JSON.parse(raw ?? ''));
    const seen = new Set([
      process.env.STORE_MFA_KEY?.toLowerCase(),
      process.env.STORE_MAIL_KEY?.toLowerCase(),
    ]);
    const keys = new Map<number, Buffer>();
    for (const [v, hex] of Object.entries(parsed)) {
      if (seen.has(hex.toLowerCase())) throw new Error();
      seen.add(hex.toLowerCase());
      keys.set(Number(v), Buffer.from(hex, 'hex'));
    }
    if (!keys.size) throw new Error();
    return keys;
  } catch {
    throw new Conflict('UNAVAILABLE');
  }
}
type Keys = ReturnType<typeof ring>;
export function secret(keys: Keys, version: number) {
  const key = keys.get(version);
  if (!key) throw new Conflict('UNAVAILABLE');
  return key;
}
export const fingerprint = (key: Buffer, tenant: string, code: string) =>
  createHmac('sha256', key).update(`stock:${tenant}:${code}`).digest('hex');
export function seal(key: Buffer, tenant: string, sku: string, code: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${tenant}:${sku}`));
  return Buffer.concat([iv, cipher.update(code, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString(
    'base64'
  );
}
export function open(key: Buffer, tenant: string, sku: string, sealed: string) {
  const data = Buffer.from(sealed, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(`${tenant}:${sku}`));
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8');
}
function keyTag(keys: Keys, v: number) {
  return createHmac('sha256', secret(keys, v)).update('accthub:card-key').digest('hex');
}
export async function verifyKeyRing(db: Db) {
  const keys = ring();
  const rows = await db.execute<{ v: number; tag: string | null }>(sql`
 with required(v) as (select distinct key_version from stock_cards union select max(version) from card_rotations group by tenant)
 select v,tag from required left join card_key_tags on version=v`);
  for (const { v, tag } of rows) {
    const key = secret(keys, v);
    if (tag === null) {
      const [r] = await db.execute<{ tenant: string; sku: string; sealed: string; fingerprint: string }>(
        sql`select tenant,sku,sealed,fingerprint from stock_cards where key_version=${v} limit 1`
      );
      if (!r || fingerprint(key, r.tenant, open(key, r.tenant, r.sku, r.sealed)) !== r.fingerprint)
        throw new Conflict('UNAVAILABLE');
      await pin(db, keys, v);
    } else if (keyTag(keys, v) !== tag) throw new Conflict('UNAVAILABLE');
  }
}
async function pin(db: Db, keys: Keys, v: number) {
  const tag = keyTag(keys, v);
  await db.execute(sql`insert into card_key_tags(version,tag) values(${v},${tag}) on conflict do nothing`);
  const [ok] = await db.execute(sql`select 1 from card_key_tags where version=${v} and tag=${tag}`);
  if (!ok) throw new Conflict('UNAVAILABLE');
}
export async function lockCards(db: Db, tenant: string) {
  await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(${`cards:${tenant}`},0))`);
}
export async function status(db: Db, tenant: string, keys = ring()) {
  const [s] = await db.execute<{
    version: number;
    remaining: string;
  }>(sql`with current_key as(select coalesce(max(version),(select max(key_version) from stock_cards where tenant=${tenant}),${Math.min(...keys.keys())}::integer) as version from card_rotations where tenant=${tenant})
 select version,(select count(*)::text from stock_cards where tenant=${tenant} and key_version<>version) as remaining from current_key`);
  return s;
}
export async function activeKeys(db: Db, tenant: string) {
  const keys = ring();
  const { version } = await status(db, tenant, keys);
  const versions = await db.execute<{ v: number }>(
    sql`select distinct key_version as v from stock_cards where tenant=${tenant} and key_version<>${version} order by v`
  );
  const live = [...versions.map((row) => row.v), version];
  for (const v of live) await pin(db, keys, v);
  return { keys, live, version };
}
export async function rotate(db: Db, tenant: string, buyer: string, expected: number, next: number) {
  return db.transaction(async (tx) => {
    await lockCards(tx, tenant);
    const keys = ring();
    const { version, remaining } = await status(tx, tenant, keys);
    if (version !== expected || next < version) throw new Conflict('STALE');
    if (next > version) {
      if (remaining !== '0') throw new Conflict('CONFLICT');

      await tx.execute(
        sql`insert into card_rotations(tenant,actor,version) values(${tenant},${buyer},${next})`
      );
    }
    const previous = await tx.execute<{ v: number }>(
      sql`select distinct key_version as v from stock_cards where tenant=${tenant} and key_version<>${next}`
    );
    for (const row of previous) await pin(tx, keys, row.v);
    await pin(tx, keys, next);
    const target = secret(keys, next);
    const rows = await tx.execute<{
      id: string;
      sku: string;
      sealed: string;
      fingerprint: string;
      key_version: number;
    }>(
      sql`select id,sku,sealed,fingerprint,key_version from stock_cards where tenant=${tenant} and key_version<>${next} order by id limit 50 for update skip locked`
    );
    if (rows.length) {
      const values = rows.map((row) => {
        const old = secret(keys, row.key_version);
        const code = open(old, tenant, row.sku, row.sealed);
        if (fingerprint(old, tenant, code) !== row.fingerprint) throw new Conflict('CONFLICT');
        return sql`(${row.id}::bigint,${seal(target, tenant, row.sku, code)},${fingerprint(target, tenant, code)})`;
      });
      await tx.execute(
        sql`update stock_cards c set sealed=v.sealed,fingerprint=v.fingerprint,key_version=${next} from (values ${sql.join(values, sql`,`)}) v(id,sealed,fingerprint) where c.tenant=${tenant} and c.id=v.id`
      );
    }
    return status(tx, tenant, keys);
  });
}
