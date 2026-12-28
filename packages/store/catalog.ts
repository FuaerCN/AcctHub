import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { post } from '../ledger/index.ts';
import { addCards } from './cards.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';

type Db = PostgresJsDatabase;
type Offer = { title: string; price: string; cost: string; available: number; published?: boolean };
type Row = Offer & { sku: string; kind: 'card' | 'license'; version: number };
const columns = sql`sku,title,price::text,cost::text,available,kind,version`;
export async function list(db: Db, tenant: string) {
  return db.execute<Row>(
    sql`select ${columns},instant,warranty_days as "warrantyDays" from offers where tenant=${tenant} and archived_at is null order by title,sku`
  );
}
type Change =
  | { mode: 'create'; item: Offer; codes?: string[]; kind?: 'card' }
  | { mode: 'update'; sku: string; item: Offer; version: number }
  | { mode: 'restock'; sku: string; codes: string[]; source?: string; expiresAt?: string; version?: number };
export async function change(db: Db, { tenant, buyer }: Actor, cmd: Change) {
  if (cmd.mode !== 'restock' && BigInt(cmd.item.price) < BigInt(cmd.item.cost))
    throw new Conflict('BELOW_COST');
  return db.transaction(async (tx) => {
    const sku = cmd.mode === 'create' ? randomUUID() : cmd.sku;
    const [before] = await tx.execute<Row>(
      sql`select ${columns} from offers where tenant=${tenant} and sku=${sku} and archived_at is null for update`
    );
    if (cmd.mode === 'create') {
      const { title, price, cost, available } = cmd.item;
      if (cmd.kind === 'card' && (available !== 0 || cmd.item.published !== false || cmd.codes))
        throw new Conflict('INVALID');
      await tx.execute(sql`insert into offers(tenant,sku,title,price,cost,available,published,kind) values
 (${tenant},${sku},${title},${price},${cost},${available},${cmd.item.published ?? true},${cmd.kind ?? (cmd.codes ? 'card' : 'license')})`);
    } else {
      if (!before) throw new Conflict('NOT_FOUND');
      if (cmd.mode === 'restock') {
        if (before.kind !== 'card') throw new Conflict('INVALID');
        if (cmd.version !== undefined && before.version !== cmd.version) throw new Conflict('STALE');
        await tx.execute(
          sql`update offers set available=available+${cmd.codes.length},version=version+1 where tenant=${tenant} and sku=${sku}`
        );
      } else {
        const { title, price, cost, available } = cmd.item;
        if (
          before.cost !== cost &&
          (
            await tx.execute(
              sql`select 1 from checkouts where tenant=${tenant} and sku=${sku} and state='pending' limit 1`
            )
          ).length
        )
          throw new Conflict('CONFLICT');
        if (before.version !== cmd.version || (before.kind === 'card' && before.available !== available))
          throw new Conflict('STALE');
        await tx.execute(
          sql`update offers set title=${title},price=${price},cost=${cost},available=${available},version=version+1 where tenant=${tenant} and sku=${sku}`
        );
      }
    }
    if (
      cmd.mode !== 'update' &&
      cmd.codes &&
      !(await addCards(tx, tenant, sku, cmd.codes, {
        actor: buyer,
        source: cmd.mode === 'restock' ? cmd.source : undefined,
        expiresAt: cmd.mode === 'restock' ? cmd.expiresAt : undefined,
      }))
    )
      throw new Conflict('DUPLICATE');
    const [after] = await tx.execute<Row>(
      sql`select ${columns} from offers where tenant=${tenant} and sku=${sku}`
    );
    await recordCatalog(tx, { tenant, buyer }, before, after);
    return { sku };
  });
}

export async function recordCatalog(
  tx: Db,
  { tenant, buyer }: Actor,
  before: Row | undefined,
  after: Row & { batch?: string; template?: string }
) {
  const { sku } = after;
  const id = randomUUID();
  await tx.execute(sql`insert into catalog_changes(id,tenant,actor,sku,before_change,after_change)
 values(${id},${tenant},${buyer},${sku},${before ? JSON.stringify(before) : null}::jsonb,${JSON.stringify(after)}::jsonb)`);
  const delta =
    BigInt(after.cost) * BigInt(after.available) - BigInt(before?.cost ?? 0) * BigInt(before?.available ?? 0);
  if (delta !== 0n)
    await post(
      tx,
      tenant,
      `stock:${id}`,
      delta > 0n ? 'inventory' : 'inventory_adjustment',
      delta > 0n ? 'inventory_adjustment' : 'inventory',
      delta > 0n ? delta : -delta
    );
}

function digest(code: string) {
  return createHash('sha256').update(code).digest('hex');
}
export async function issue(db: Db, { tenant, buyer }: Actor, cents: string) {
  const code = randomBytes(18).toString('hex').toUpperCase();
  await db.execute(
    sql`insert into vouchers(tenant,digest,cents,issued_by) values(${tenant},${digest(code)},${cents},${buyer})`
  );
  return { code };
}
export async function redeem(db: Db, { tenant, buyer }: Actor, code: string) {
  const hash = digest(code.toUpperCase());
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{ cents: string; redeemed_by: string | null }>(
      sql`select cents::text,redeemed_by from vouchers where tenant=${tenant} and digest=${hash} and revoked_at is null for update`
    );
    if (!row || (row.redeemed_by && row.redeemed_by !== buyer)) throw new Conflict('UNAVAILABLE');
    if (!row.redeemed_by) {
      await tx.execute(
        sql`update vouchers set redeemed_by=${buyer},redeemed_at=now() where tenant=${tenant} and digest=${hash}`
      );
      await post(tx, tenant, `voucher:${hash}`, 'voucher_expense', `wallet:${buyer}`, BigInt(row.cents));
    }
    return { cents: row.cents };
  });
}

export async function voucherBatch(
  db: Db,
  { tenant, buyer }: Actor,
  input: { cents: string; count: number; prefix: string; note: string }
) {
  const codes = Array.from(
    { length: input.count },
    () => input.prefix + randomBytes(18).toString('hex').toUpperCase()
  );
  await db.execute(sql`insert into vouchers(tenant,digest,cents,issued_by,batch_note,hint)
 select ${tenant},v.digest,${input.cents},${buyer},${input.note},v.hint from jsonb_to_recordset(${JSON.stringify(codes.map((code) => ({ digest: digest(code), hint: `${input.prefix}••••${code.slice(-4)}` })))}::jsonb) as v(digest text,hint text)`);
  return { codes };
}
export function voucherHistory(db: Db, tenant: string) {
  return db.execute(sql`select v.id,v.hint,v.cents::text,v.batch_note as note,v.issued_at as issued,
   a.email,v.redeemed_at as redeemed from vouchers v left join accounts a on a.tenant=v.tenant and a.buyer=v.redeemed_by
   where v.tenant=${tenant} and v.revoked_at is null order by v.issued_at desc,v.id limit 500`);
}
export async function revokeVoucher(db: Db, { tenant, buyer }: Actor, id: string) {
  const [revoked] = await db.execute(sql`with revoked as (
  update vouchers set revoked_at=clock_timestamp()
  where tenant=${tenant} and id=${id} and redeemed_at is null and revoked_at is null returning tenant,id)
  insert into promotion_actions(tenant,actor,target,action)
  select tenant,${buyer},id,'revokeVoucher' from revoked returning id`);
  return !!revoked;
}
