import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { Conflict } from './conflict.ts';
import { activeKeys, cardKeys, fingerprint, lockCards, open, seal, secret } from './keyring.ts';
export async function assertCardKeys(db: Db, tenant: string) {
  using keys = cardKeys();
  await activeKeys(db, tenant, keys);
}
export async function addCards(db: Db, tenant: string, sku: string, codes: string[]) {
  if (!codes.length || new Set(codes).size !== codes.length) return false;
  return db.transaction(async (tx) => {
    await lockCards(tx, tenant);
    using keys = cardKeys();
    const { version, live } = await activeKeys(tx, tenant, keys);
    const hashes = live.flatMap((v) => codes.map((code) => fingerprint(secret(keys, v), tenant, code)));
    const [exists] = await tx.execute(
      sql`select 1 from stock_cards where tenant=${tenant} and fingerprint in (${sql.join(
        hashes.map((h) => sql`${h}`),
        sql`,`
      )}) limit 1`
    );
    if (exists) return false;
    const key = secret(keys, version);
    const values = codes.map(
      (code) =>
        sql`(${tenant},${sku},${fingerprint(key, tenant, code)},${seal(key, tenant, sku, code)},${version})`
    );
    await tx.execute(
      sql`insert into stock_cards(tenant,sku,fingerprint,sealed,key_version) values ${sql.join(values, sql`,`)}`
    );
    return true;
  });
}
export async function reserveCard(db: Db, tenant: string, sku: string, id: string, selection?: string) {
  const result = await db.execute(sql`update stock_cards set order_id=${id} where id=(
 select id from stock_cards where tenant=${tenant} and sku=${sku} and order_id is null and corrupted_at is null and (${selection ?? null}::bigint is null or id=${selection ?? null}::bigint) order by id limit 1 for update
 ) returning id`);
  if (!result.length && selection) throw new Conflict('SOLD_OUT');
  if (result.length !== 1) throw new Error('卡密与可售库存不一致');
}
export async function reveal(
  db: Db,
  tenant: string,
  buyer: string,
  id: string,
  channel: 'store' | 'reseller' = 'store'
) {
  const [row] = await db.execute<{
    sealed: string;
    key_version: number;
    sku: string;
  }>(sql`select c.sealed,c.key_version,p.sku from purchases p join stock_cards c
 on c.tenant=p.tenant and c.sku=p.sku and c.order_id=p.id
 where p.tenant=${tenant} and p.buyer=${buyer} and p.id=${id} and p.state='claimed' and not exists(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id) and not exists(select 1 from seat_terms s where s.tenant=p.tenant and s.order_id=p.id and s.expires_at<=clock_timestamp()) and p.channel=${channel}`);
  if (!row) return null;
  using keys = cardKeys(row.key_version);
  return open(secret(keys, row.key_version), tenant, row.sku, row.sealed);
}
