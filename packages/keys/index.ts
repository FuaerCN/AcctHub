import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';

export type Scope = 'mfa' | 'mail';
type Domain = Scope | 'card';
type Versions = Pick<Set<number>, 'keys' | 'has' | 'size'>;
class Keys extends Map<number, Buffer> {
  [Symbol.dispose]() {
    for (const bytes of this.values()) bytes.fill(0);
    this.clear();
  }
}
function readSourceFile(path: string) {
  const bytes = readFileSync(path);
  try {
    return bytes.toString('utf8');
  } finally {
    bytes.fill(0);
  }
}
export class KeyFailure extends Error {}
function scan(scope: Domain, visit: (v: number, hex: string) => void) {
  try {
    const seen = new Set<string>();
    for (const name of ['card', 'mfa', 'mail'] as const) {
      const prefix = `STORE_${name.toUpperCase()}_KEYS`;
      const path = process.env[`${prefix}_FILE`],
        value = process.env[prefix];
      if (!path && !value) continue;
      if (path && value) throw new Error();
      const entries = z
        .record(z.string().regex(/^[1-9]\d{0,8}$/), z.string().regex(/^[0-9a-f]{64}$/i))
        .parse(JSON.parse(path ? readSourceFile(path) : (value ?? '')));
      if (!Object.keys(entries).length) throw new Error();
      for (const [v, hex] of Object.entries(entries)) {
        if (seen.has(hex.toLowerCase())) throw new Error();
        seen.add(hex.toLowerCase());
        if (scope === name) visit(Number(v), hex);
      }
    }
  } catch {
    throw new KeyFailure('UNAVAILABLE');
  }
}
export function keyVersions(scope: Domain) {
  const versions = new Set<number>();
  scan(scope, (v) => versions.add(v));
  return versions;
}
// 返回值必须由调用方以 using 持有。配置后半段失败时尚未交付所有权，在这里清理。
export function keysFor(scope: Domain, only?: number) {
  const keys = new Keys();
  try {
    scan(scope, (v, hex) => {
      if (only !== undefined && only !== v) return;
      const bytes = Buffer.alloc(32);
      keys.set(v, bytes);
      bytes.write(hex, 'hex');
    });
    return keys;
  } catch (error) {
    keys[Symbol.dispose]();
    throw error;
  }
}
export function material(keys: Keys, version: number) {
  const value = keys.get(version);
  if (!value) throw new KeyFailure('UNAVAILABLE');
  return value;
}
export function encrypt(key: Buffer, aad: string, plaintext: string | Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad));
  return Buffer.concat([iv, cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]).toString(
    'base64'
  );
}
export function decryptVersion(scope: Domain, version: number, aad: string, sealed: string) {
  using keys = keysFor(scope, version);
  return decrypt(material(keys, version), aad, sealed);
}
export function decrypt(key: Buffer, aad: string, sealed: string) {
  return withPlaintext(key, aad, sealed, (plain) => plain.toString('utf8'));
}
// GCM 在 final 验证成功前不交付明文。同步回调仅借用明文，禁止异步持有。
export function withPlaintext<T>(key: Buffer, aad: string, sealed: string, use: (bytes: Buffer) => T): T {
  let bytes: Buffer | undefined;
  try {
    try {
      const raw = Buffer.from(sealed, 'base64');
      const cipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12));
      cipher.setAAD(Buffer.from(aad));
      cipher.setAuthTag(raw.subarray(-16));
      bytes = cipher.update(raw.subarray(12, -16));
      const tail = cipher.final();
      if (tail.length) {
        tail.fill(0);
        throw new KeyFailure('UNAVAILABLE');
      }
    } catch {
      throw new KeyFailure('UNAVAILABLE');
    }
    return use(bytes);
  } finally {
    bytes?.fill(0);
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
    if (sample) withPlaintext(key, aad(scope, sample), sample.sealed, () => undefined);
    await db.execute(
      sql`INSERT INTO data_key_tags(scope,version,tag) VALUES(${scope},${v},${tag}) ON CONFLICT DO NOTHING`
    );
    existing = await read();
  }
  if (existing !== tag) throw new KeyFailure('UNAVAILABLE');
  return key;
}
export async function verifyDataKeys(db: Db, scope: Scope) {
  using keys = keysFor(scope);
  const required = await db.execute<{ v: number }>(sql`
 SELECT DISTINCT key_version AS v ${readSource(scope)} WHERE sealed IS NOT NULL
 ${scope === 'mail' ? sql`UNION SELECT key_version FROM integration_settings WHERE sealed IS NOT NULL` : sql`UNION SELECT key_version FROM authenticator_items`}
 UNION SELECT max(version) FROM data_rotations WHERE scope=${scope} GROUP BY tenant`);
  for (const { v } of required) await pin(db, scope, v, keys);
}
async function current(db: Db, scope: Scope, tenant: string, keys: Versions) {
  if (!keys.size) throw new KeyFailure('UNAVAILABLE');
  const [row] = await db.execute<{ v: number }>(sql`SELECT coalesce(
 (SELECT max(version) FROM data_rotations WHERE tenant=${tenant} AND scope=${scope}),
 greatest((SELECT max(key_version) ${readSource(scope)} WHERE tenant=${tenant} AND sealed IS NOT NULL),${scope === 'mail' ? sql`(SELECT max(key_version) FROM integration_settings WHERE tenant=${tenant})` : sql`(SELECT max(key_version) FROM authenticator_items WHERE tenant=${tenant})`}),
 (SELECT ${scope === 'mail' ? sql`mail_floor` : sql`mfa_floor`} FROM custody_releases ORDER BY revision DESC LIMIT 1),
 ${Math.min(...keys.keys())}::integer) AS v`);
  return row.v;
}
export async function writeKey(tx: Db, scope: Scope, tenant: string, keys: Keys) {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock_shared(hashtextextended(${`keys:${scope}:${tenant}`},0))`
  );
  const version = await current(tx, scope, tenant, keys);
  return { version, key: await pin(tx, scope, version, keys) };
}
export async function keyStatus(db: Db, scope: Scope, tenant: string, keys: Versions = keyVersions(scope)) {
  if (!keys.size) return { version: 0, remaining: '0', available: [] };
  const version = await current(db, scope, tenant, keys);
  if (!keys.has(version)) throw new KeyFailure('UNAVAILABLE');
  const [row] = await db.execute<{
    remaining: string;
  }>(sql`SELECT count(*)::text AS remaining ${readSource(scope)}
 WHERE tenant=${tenant} AND sealed IS NOT NULL AND key_version<>${version}`);
  return {
    version,
    remaining: String(
      BigInt(row.remaining) +
        BigInt(
          (
            await db.execute<{ n: string }>(
              scope === 'mail'
                ? sql`SELECT count(*)::text AS n FROM integration_settings WHERE tenant=${tenant} AND key_version<>${version}`
                : sql`SELECT count(*)::text AS n FROM authenticator_items WHERE tenant=${tenant} AND key_version<>${version}`
            )
          )[0].n
        )
    ),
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
    using keys = keysFor(scope);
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
        return withPlaintext(
          material(keys, row.key_version),
          binding,
          row.sealed,
          (plain) => sql`(${row.id}::uuid,${encrypt(target, binding, plain)})`
        );
      });
      await tx.execute(sql`${scope === 'mfa' ? sql`UPDATE account_factors` : sql`UPDATE mail_outbox`} r SET sealed=v.body,key_version=${next}
 FROM (VALUES ${sql.join(values, sql`,`)}) v(pk,body)
 WHERE r.tenant=${tenant} AND r.${column(scope)}=v.pk`);
    }
    if (scope === 'mfa' && rows.length < 50) {
      const items = await tx.execute<Entry>(
        sql`SELECT tenant,buyer,id,sealed,key_version FROM authenticator_items WHERE tenant=${tenant} AND key_version<>${next} ORDER BY buyer,id LIMIT ${50 - rows.length} FOR UPDATE SKIP LOCKED`
      );
      for (const item of items) {
        const binding = `vault:${tenant}:${item.buyer}:${item.id}`;
        const sealed = withPlaintext(material(keys, item.key_version), binding, item.sealed, (bytes) =>
          encrypt(target, binding, bytes)
        );
        await tx.execute(
          sql`UPDATE authenticator_items SET sealed=${sealed},key_version=${next} WHERE tenant=${tenant} AND buyer=${item.buyer} AND id=${item.id}`
        );
      }
    }
    if (scope === 'mail' && rows.length < 50) {
      const configs = await tx.execute<Entry>(
        sql`SELECT tenant,buyer,id,sealed,key_version FROM integration_settings WHERE tenant=${tenant} AND key_version<>${next} ORDER BY id LIMIT ${50 - rows.length} FOR UPDATE SKIP LOCKED`
      );
      for (const row of configs) {
        const binding = `integration:${tenant}:${row.id}`;
        const sealed = withPlaintext(material(keys, row.key_version), binding, row.sealed, (bytes) =>
          encrypt(target, binding, bytes)
        );
        await tx.execute(
          sql`UPDATE integration_settings SET sealed=${sealed},key_version=${next} WHERE tenant=${tenant} AND id=${row.id}`
        );
      }
    }
    return await keyStatus(tx, scope, tenant, keys);
  });
}
