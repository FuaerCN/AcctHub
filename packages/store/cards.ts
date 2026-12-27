import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { Conflict } from './conflict.ts';

type Db = PostgresJsDatabase;
function key() {
  const raw = process.env.STORE_CARD_KEY;
  if (!raw || !/^[0-9a-f]{64}$/i.test(raw)) throw new Error('卡密存储需要配置独立密钥');
  return Buffer.from(raw, 'hex');
}
export async function addCards(db: Db, tenant: string, sku: string, codes: string[]) {
  const secret = key();
  const values = codes.map((code) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', secret, iv);
    cipher.setAAD(Buffer.from(`${tenant}:${sku}`));
    const sealed = Buffer.concat([
      iv,
      cipher.update(code, 'utf8'),
      cipher.final(),
      cipher.getAuthTag(),
    ]).toString('base64');
    const fingerprint = createHmac('sha256', secret).update(`stock:${tenant}:${code}`).digest('hex');
    return sql`(${tenant},${sku},${fingerprint},${sealed})`;
  });
  const rows =
    await db.execute(sql`insert into stock_cards(tenant,sku,fingerprint,sealed) values ${sql.join(values, sql`,`)}
 on conflict (tenant,fingerprint) do nothing returning id`);
  return rows.length === codes.length;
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
    sku: string;
  }>(sql`select c.sealed,p.sku from purchases p join stock_cards c
 on c.tenant=p.tenant and c.sku=p.sku and c.order_id=p.id
 where p.tenant=${tenant} and p.buyer=${buyer} and p.id=${id} and p.state='claimed' and not exists(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id) and not exists(select 1 from seat_terms s where s.tenant=p.tenant and s.order_id=p.id and s.expires_at<=clock_timestamp()) and p.channel=${channel}`);
  if (!row) return null;
  const data = Buffer.from(row.sealed, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key(), data.subarray(0, 12));
  cipher.setAAD(Buffer.from(`${tenant}:${row.sku}`));
  cipher.setAuthTag(data.subarray(-16));
  return Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString('utf8');
}
