import { createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { decrypt, encrypt, keysFor, keyVersions, withPlaintext } from '../keys/index.ts';
import { Conflict } from './conflict.ts';

function required<T extends { size: number }>(load: () => T) {
  try {
    const keys = load();
    if (!keys.size) throw new Error();
    return keys;
  } catch {
    throw new Conflict('UNAVAILABLE');
  }
}
export const ring = () => required(() => keyVersions('card'));
export const cardKeys = (version?: number) => required(() => keysFor('card', version));
type Keys = ReturnType<typeof cardKeys>;
export function secret(keys: Keys, version: number) {
  const key = keys.get(version);
  if (!key) throw new Conflict('UNAVAILABLE');
  return key;
}
export const fingerprint = (key: Buffer, tenant: string, code: string | Buffer) =>
  createHmac('sha256', key).update(`stock:${tenant}:`).update(code).digest('hex');
export function seal(key: Buffer, tenant: string, sku: string, code: string | Buffer) {
  return encrypt(key, `${tenant}:${sku}`, code);
}
export function open(key: Buffer, tenant: string, sku: string, sealed: string) {
  return decrypt(key, `${tenant}:${sku}`, sealed);
}
export function formContext(row: {
  tenant: string;
  buyer: string;
  sku: string;
  request_id: string;
  revision: number;
}) {
  return `purchase-form:${row.tenant}:${row.buyer}:${row.sku}:${row.request_id}:${row.revision}`;
}
function keyTag(keys: Keys, v: number) {
  return createHmac('sha256', secret(keys, v)).update('accthub:card-key').digest('hex');
}
export async function verifyKeyRing(db: Db) {
  using keys = cardKeys();
  const rows = await db.execute<{ v: number; tag: string | null }>(sql`
 with required(v) as (select distinct key_version from stock_cards union select key_version from purchase_answers union select max(version) from card_rotations group by tenant)
 select v,tag from required left join card_key_tags on version=v`);
  for (const { v, tag } of rows) {
    const key = secret(keys, v);
    if (tag === null) {
      const [r] = await db.execute<{ tenant: string; sku: string; sealed: string; fingerprint: string }>(
        sql`select tenant,sku,sealed,fingerprint from stock_cards where key_version=${v} limit 1`
      );
      if (
        !r ||
        withPlaintext(key, `${r.tenant}:${r.sku}`, r.sealed, (code) => fingerprint(key, r.tenant, code)) !==
          r.fingerprint
      )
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
export async function status(db: Db, tenant: string, keys: Pick<Keys, 'keys'> = ring()) {
  const [s] = await db.execute<{
    version: number;
    remaining: string;
  }>(sql`with current_key as(select coalesce(max(version),greatest((select max(key_version) from stock_cards where tenant=${tenant}),(select max(key_version) from purchase_answers where tenant=${tenant})),(select card_floor from custody_releases order by revision desc limit 1),${Math.min(...keys.keys())}::integer) as version from card_rotations where tenant=${tenant})
 select version,((select count(*) from stock_cards where tenant=${tenant} and key_version<>version)+(select count(*) from purchase_answers where tenant=${tenant} and key_version<>version))::text as remaining from current_key`);
  return s;
}
export async function activeKeys(db: Db, tenant: string, keys: Keys) {
  const { version } = await status(db, tenant, keys);
  const versions = await db.execute<{ v: number }>(
    sql`select distinct key_version as v from stock_cards where tenant=${tenant} and key_version<>${version} order by v`
  );
  const live = [...versions.map((row) => row.v), version];
  for (const v of live) await pin(db, keys, v);
  return { live, version };
}
export async function rotate(db: Db, tenant: string, buyer: string, expected: number, next: number) {
  return db.transaction(async (tx) => {
    await lockCards(tx, tenant);
    using keys = cardKeys();
    const { version, remaining } = await status(tx, tenant, keys);
    if (version !== expected || next < version) throw new Conflict('STALE');
    if (next > version) {
      if (remaining !== '0') throw new Conflict('CONFLICT');

      await tx.execute(
        sql`insert into card_rotations(tenant,actor,version) values(${tenant},${buyer},${next})`
      );
    }
    const previous = await tx.execute<{ v: number }>(
      sql`select distinct key_version as v from stock_cards where tenant=${tenant} and key_version<>${next}
      union select key_version from purchase_answers where tenant=${tenant} and key_version<>${next}`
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
        return withPlaintext(old, `${tenant}:${row.sku}`, row.sealed, (code) => {
          if (fingerprint(old, tenant, code) !== row.fingerprint) throw new Conflict('CONFLICT');
          return sql`(${row.id}::bigint,${seal(target, tenant, row.sku, code)},${fingerprint(target, tenant, code)})`;
        });
      });
      await tx.execute(
        sql`update stock_cards c set sealed=v.sealed,fingerprint=v.fingerprint,key_version=${next} from (values ${sql.join(values, sql`,`)}) v(id,sealed,fingerprint) where c.tenant=${tenant} and c.id=v.id`
      );
    }
    // 两类密文每轮合计最多处理 50 条，表单不参与卡密指纹去重。
    if (rows.length < 50) {
      const answers = await tx.execute<{
        tenant: string;
        buyer: string;
        sku: string;
        request_id: string;
        revision: number;
        sealed: string;
        key_version: number;
      }>(sql`
        select tenant,buyer,sku,request_id,revision,sealed,key_version from purchase_answers
        where tenant=${tenant} and key_version<>${next} order by buyer,request_id limit ${50 - rows.length} for update skip locked`);
      if (answers.length) {
        const values = answers.map((answer) => {
          const context = formContext(answer);
          const sealed = withPlaintext(secret(keys, answer.key_version), context, answer.sealed, (bytes) =>
            encrypt(target, context, bytes)
          );
          return sql`(${answer.buyer}::uuid,${answer.request_id}::uuid,${sealed})`;
        });
        await tx.execute(sql`update purchase_answers a set sealed=v.sealed,key_version=${next}
          from (values ${sql.join(values, sql`,`)}) v(buyer,request_id,sealed)
          where a.tenant=${tenant} and a.buyer=v.buyer and a.request_id=v.request_id`);
      }
    }
    return await status(tx, tenant, keys);
  });
}
