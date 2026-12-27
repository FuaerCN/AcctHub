import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

export type Scope = 'mfa' | 'mail';
type Keys = Map<number, Buffer>;
export class KeyFailure extends Error {}
export function keysFor(scope: Scope | 'card') {
  try {
    const seen = new Set<string>();
    const keys: Keys = new Map();
    for (const name of ['card', 'mfa', 'mail'] as const) {
      const prefix = `STORE_${name.toUpperCase()}_KEYS`;
      const path = process.env[`${prefix}_FILE`],
        value = process.env[prefix];
      if (!path && !value) continue;
      if (path && value) throw new Error();
      const entries = z
        .record(z.string().regex(/^[1-9]\d{0,8}$/), z.string().regex(/^[0-9a-f]{64}$/i))
        .parse(JSON.parse(path ? readFileSync(path, 'utf8') : (value ?? '')));
      if (!Object.keys(entries).length) throw new Error();
      for (const [v, hex] of Object.entries(entries)) {
        if (seen.has(hex.toLowerCase())) throw new Error();
        seen.add(hex.toLowerCase());
        if (scope === name) keys.set(Number(v), Buffer.from(hex, 'hex'));
      }
    }
    return keys;
  } catch {
    throw new KeyFailure('UNAVAILABLE');
  }
}
export function material(keys: Keys, version: number) {
  const value = keys.get(version);
  if (!value) throw new KeyFailure('UNAVAILABLE');
  return value;
}
export function encrypt(key: Buffer, aad: string, plaintext: string) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([iv, cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()]).toString(
    'base64'
  );
}
export function decrypt(key: Buffer, aad: string, sealed: string) {
  try {
    const raw = Buffer.from(sealed, 'base64');
    const cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
    cipher.setAAD(Buffer.from(aad));
    cipher.setAuthTag(raw.subarray(-16));
    return Buffer.concat([cipher.update(raw.subarray(12, -16)), cipher.final()]).toString('utf8');
  } catch {
    throw new KeyFailure('UNAVAILABLE');
  }
}
type Entry = { tenant: string; buyer: string | null; id: string; key_version: number; sealed: string };
const readSource = (scope: Scope) => (scope === 'mfa' ? sql`FROM account_factors` : sql`FROM mail_outbox`);
const column = (scope: Scope) => (scope === 'mfa' ? sql`buyer` : sql`id`);
function aad(scope: Scope, r: Entry) {
  return scope === 'mfa' ? `totp:${r.tenant}:${r.buyer}` : `${r.id}:${r.tenant}:${r.buyer}`;
}
async function pin(db: Db, scope: Scope, v: number, keys: Keys) {
  const key = material(keys, v);
  const tag = createHmac('sha256', key).update('accthub:data-key').digest('hex');
  const read = async () => {
    const [r] = await db.execute<{ tag: string }>(
      sql`SELECT tag FROM data_key_tags WHERE scope=${scope} AND version=${v}`
    );
    return r?.tag;
  };
  let existing = await read();
  if (!existing) {
    // 首次升级要先验证旧密文，不能直接登记未经核实的新配置。
    const [sample] = await db.execute<Entry>(
      sql`SELECT tenant,buyer,${column(scope)} AS id,sealed,key_version ${readSource(scope)} WHERE key_version=${v} AND sealed IS NOT NULL LIMIT 1`
    );
    if (sample) decrypt(key, aad(scope, sample), sample.sealed);
    await db.execute(
      sql`INSERT INTO data_key_tags(scope,version,tag) VALUES(${scope},${v},${tag}) ON CONFLICT DO NOTHING`
    );
    existing = await read();
  }
  if (existing !== tag) throw new KeyFailure('UNAVAILABLE');
  return key;
}
export async function verifyDataKeys(db: Db, scope: Scope) {
  const keys = keysFor(scope);
  const required = await db.execute<{ v: number }>(sql`
 SELECT DISTINCT key_version AS v ${readSource(scope)} WHERE sealed IS NOT NULL
 UNION SELECT max(version) FROM data_rotations WHERE scope=${scope} GROUP BY tenant`);
  for (const { v } of required) await pin(db, scope, v, keys);
}
async function current(db: Db, scope: Scope, tenant: string, keys: Keys) {
  if (!keys.size) throw new KeyFailure('UNAVAILABLE');
  const [row] = await db.execute<{ v: number }>(sql`SELECT coalesce(
 (SELECT max(version) FROM data_rotations WHERE tenant=${tenant} AND scope=${scope}),
 (SELECT max(key_version) ${readSource(scope)} WHERE tenant=${tenant} AND sealed IS NOT NULL),
 (SELECT ${scope === 'mail' ? sql`mail_floor` : sql`mfa_floor`} FROM custody_releases ORDER BY revision DESC LIMIT 1),
 ${Math.min(...keys.keys())}::integer) AS v`);
  return row.v;
}
export async function writeKey(tx: Db, scope: Scope, tenant: string, keys = keysFor(scope)) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`keys:${scope}:${tenant}`},0))`
  );
  const version = await current(tx, scope, tenant, keys);
  return { version, key: await pin(tx, scope, version, keys) };
}
export async function keyStatus(db: Db, scope: Scope, tenant: string, keys = keysFor(scope)) {
  if (!keys.size) return { version: 0, remaining: '0', available: [] };
  const version = await current(db, scope, tenant, keys);
  material(keys, version);
  const [row] = await db.execute<{
    remaining: string;
  }>(sql`SELECT count(*)::text AS remaining ${readSource(scope)}
 WHERE tenant=${tenant} AND sealed IS NOT NULL AND key_version<>${version}`);
  return {
    version,
    remaining: row.remaining,
    available: [...keys.keys()].filter((v) => v > version).sort((a, b) => a - b),
  };
}
export async function rotateData(
  db: Db,
  scope: Scope,
  tenant: string,
  actor: string,
  expected: number,
  next: number
) {
  return db.transaction(async (tx) => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`keys:${scope}:${tenant}`},0))`);
    const keys = keysFor(scope);
    const state = await keyStatus(tx, scope, tenant, keys);
    if (!state.version || expected !== state.version || next < expected) throw new KeyFailure('STALE');
    if (next > expected && state.remaining !== '0') throw new KeyFailure('CONFLICT');
    const target = await pin(tx, scope, next, keys);
    if (next > expected) {
      await pin(tx, scope, expected, keys);
      await tx.execute(
        sql`INSERT INTO data_rotations(tenant,scope,version,actor) VALUES(${tenant},${scope},${next},${actor})`
      );
    }
    const rows =
      await tx.execute<Entry>(sql`SELECT tenant,buyer,${column(scope)} AS id,sealed,key_version ${readSource(scope)}
 WHERE tenant=${tenant} AND key_version<>${next} AND sealed IS NOT NULL
 ORDER BY ${column(scope)} LIMIT 50 FOR UPDATE SKIP LOCKED`);
    if (rows.length) {
      const values = rows.map((row) => {
        const binding = aad(scope, row);
        const plain = decrypt(material(keys, row.key_version), binding, row.sealed);
        return sql`(${row.id}::uuid,${encrypt(target, binding, plain)})`;
      });
      await tx.execute(sql`${scope === 'mfa' ? sql`UPDATE account_factors` : sql`UPDATE mail_outbox`} r SET sealed=v.body,key_version=${next}
 FROM (VALUES ${sql.join(values, sql`,`)}) v(pk,body)
 WHERE r.tenant=${tenant} AND r.${column(scope)}=v.pk`);
    }
    return keyStatus(tx, scope, tenant, keys);
  });
}
