import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { type Actor, Conflict, finish } from './index.ts';
import { activeKeys, cardKeys, fingerprint, lockCards, open, secret } from './keyring.ts';
import { swap } from './rescue.ts';

function owner(a: Actor) {
  if (a.role !== 'admin' || a.duty) throw new Conflict('FORBIDDEN');
}
function audit(
  tx: Db,
  a: Actor,
  action: 'cardLookup' | 'cardExport' | 'manualConfirm',
  quantity: number,
  sku?: string,
  id?: string | null,
  note = ''
) {
  return tx.execute(
    sql`INSERT INTO stock_access_events(tenant,actor,action,quantity,sku,order_id,note) VALUES(${a.tenant},${a.buyer},${action},${quantity},${sku ?? null},${id ?? null},${note})`
  );
}
export function locate(db: Db, a: Actor, code: string) {
  owner(a);
  return db.transaction(async (tx) => {
    const { tenant } = a;
    await lockCards(tx, tenant);
    using keys = cardKeys();
    const { live } = await activeKeys(tx, tenant, keys);
    const hashes = live.map((v) => sql`${fingerprint(secret(keys, v), tenant, code)}`);
    const rows = await tx.execute<{
      sku: string;
      orderId: string | null;
    }>(sql`SELECT c.id::text,c.sku,o.title,p.id AS "orderId",p.finished_at AS sold,p.state,
 CASE WHEN c.removed_at IS NOT NULL OR c.corrupted_at IS NOT NULL THEN 'disabled'
 WHEN c.order_id IS NOT NULL THEN 'sold'
 WHEN EXISTS(SELECT FROM sellable_cards sc WHERE sc.id=c.id AND sc.tenant=c.tenant) THEN 'available' ELSE 'disabled' END AS status
 FROM stock_cards c JOIN offers o ON (o.tenant,o.sku)=(c.tenant,c.sku)
 LEFT JOIN purchases p ON p.tenant=c.tenant AND p.id=coalesce(c.order_id,c.original_order_id)
 WHERE c.tenant=${tenant} AND c.fingerprint IN (${sql.join(hashes, sql`,`)})`);
    await audit(tx, a, 'cardLookup', rows.length, rows[0]?.sku, rows[0]?.orderId);
    return rows;
  });
}
export function exportStock(db: Db, a: Actor, sku: string) {
  owner(a);
  return db.transaction(async (tx) => {
    const { tenant } = a;
    const [item] = await tx.execute(
      sql`SELECT sku FROM offers WHERE tenant=${tenant} AND sku=${sku} AND kind='card' AND archived_at IS NULL FOR SHARE`
    );
    if (!item) throw new Conflict('NOT_FOUND');
    await lockCards(tx, tenant);
    const rows = await tx.execute<{
      sealed: string;
      v: number;
    }>(sql`SELECT c.sealed,c.key_version AS v FROM sellable_cards s JOIN stock_cards c USING(tenant,sku,id)
 WHERE s.tenant=${tenant} AND s.sku=${sku} ORDER BY c.id LIMIT 5001 FOR SHARE OF c`);
    if (rows.length > 5000) throw new Conflict('UNAVAILABLE');
    if (!rows.length) throw new Conflict('SOLD_OUT');
    using keys = cardKeys();
    const codes = rows.map((r) => open(secret(keys, r.v), tenant, sku, r.sealed));
    if (codes.some((code) => /[\r\n]/.test(code))) throw new Conflict('INVALID');
    await audit(tx, a, 'cardExport', codes.length, sku);
    return { codes };
  });
}
export function confirmPaid(db: Db, a: Actor, id: string, input: { code: string; note: string }) {
  owner(a);
  return db.transaction(async (tx) => {
    const { tenant } = a;
    const [p] = await tx.execute<{
      sku: string;
      buyer: string;
      old: string | null;
      price: string;
      kind: string;
      expired: boolean;
    }>(sql`SELECT p.sku,p.buyer,p.kind,p.price::text,c.id::text AS old,b.expires_at<=now() AS expired FROM purchases p
 LEFT JOIN stock_cards c ON c.tenant=p.tenant AND c.order_id=p.id
 LEFT JOIN inventory_batches b ON (b.tenant,b.sku,b.id)=(c.tenant,c.sku,c.batch_id)
 WHERE p.tenant=${tenant} AND p.id=${id} AND p.channel='store' AND p.state='reserved' AND p.group_id IS NULL AND p.bundle_id IS NULL AND p.buyer<>${a.buyer}
 FOR UPDATE OF p`);
    if (!p || p.expired) throw new Conflict('ORDER_FINAL');
    if (input.code) {
      if (p.kind !== 'card' || !p.old) throw new Conflict('INVALID');
      await swap(tx, a, id, { ...p, old: p.old }, { action: 'manual', code: input.code, source: '人工补卡' });
    } else {
      if (p.kind === 'card' && !p.old) throw new Conflict('UNAVAILABLE');
      const order = await finish(tx, { tenant, buyer: p.buyer }, id, 'claimed');
      if (!order) throw new Conflict('NOT_FOUND');
    }
    await audit(tx, a, 'manualConfirm', 1, p.sku, id, input.note);
    return { ok: true, status: 'delivered' };
  });
}
