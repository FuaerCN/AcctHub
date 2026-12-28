import { createHash, randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import type { FormAnswers } from '../contracts/forms.ts';
import { bindAgentTenant } from '../database/scope.ts';
import { reveal } from '../store/cards.ts';
import { offerForm } from '../store/forms.ts';
import { type Actor, buy, Conflict, finish, type Purchase } from '../store/index.ts';

type Db = PostgresJsDatabase;
const digest = (key: string) => createHash('sha256').update(key).digest('hex');
export async function currentKey(db: Db, actor: Actor) {
  const [row] = await db.execute<{ id: string; issued: string }>(sql`
 SELECT id,issued_at AS issued FROM reseller_keys
 WHERE tenant=${actor.tenant} AND buyer=${actor.buyer} AND revoked_at IS NULL`);
  return row ?? null;
}
export async function issueKey(db: Db, actor: Actor) {
  const key = `ah_${randomBytes(32).toString('hex')}`;
  const [row] = await db.execute<{ id: string }>(sql`
 INSERT INTO reseller_keys(tenant,buyer,digest)
 SELECT tenant,buyer,${digest(key)} FROM accounts
 WHERE tenant=${actor.tenant} AND buyer=${actor.buyer} AND role='agent' AND not suspended
 ON CONFLICT (tenant,buyer) WHERE revoked_at IS NULL DO NOTHING RETURNING id`);
  if (!row) throw new Conflict('CONFLICT');
  return { id: row.id, key };
}
// 条件撤销和签发共用事务，同一代密钥只能轮换一次。
export function rotateAgentKey(db: Db, actor: Actor, id: string) {
  return db.transaction(async (tx) => {
    if (!(await revokeKey(tx, actor, id))) throw new Conflict('CONFLICT');
    return issueKey(tx, actor);
  });
}
export async function revokeKey(db: Db, actor: Actor, id: string) {
  const rows = await db.execute(sql`
 UPDATE reseller_keys SET revoked_at=clock_timestamp()
 WHERE tenant=${actor.tenant} AND buyer=${actor.buyer} AND id=${id} AND revoked_at IS NULL RETURNING id`);
  return rows.length === 1;
}

// 业务操作与密钥、角色检查处于同一事务，撤销完成后旧凭据不能发起新操作。
export async function accessList(db: Db, actor: Actor, addresses?: string[]) {
  const columns = sql`array(select host(ip) from unnest(reseller_addresses) as ip) as addresses`;
  const owner = sql`tenant=${actor.tenant} and buyer=${actor.buyer} and role='agent' and not suspended`;
  const [result] = await db.execute<{ addresses: string[] }>(
    addresses
      ? sql`update accounts set reseller_addresses=array(select distinct value::inet from jsonb_array_elements_text(${JSON.stringify(addresses)}::jsonb) order by 1) where ${owner} returning ${columns}`
      : sql`select ${columns} from accounts where ${owner}`
  );
  if (!result) throw new Conflict('CONFLICT');
  return result;
}
export async function withAgent<T>(
  db: Db,
  key: string,
  run: (tx: Db, actor: Actor) => Promise<T>,
  address?: string
) {
  return db.transaction(async (tx) => {
    const [actor] = await tx.execute<Actor>(sql`
 SELECT tenant,buyer,role FROM reseller_keys JOIN accounts USING(tenant,buyer)
 WHERE digest=${digest(key)} AND revoked_at IS NULL AND role='agent' AND not suspended AND (cardinality(reseller_addresses)=0 OR ${address ?? null}::inet=ANY(reseller_addresses)) FOR SHARE`);
    if (!actor) return null;
    await bindAgentTenant(tx, actor.tenant);
    return run(tx, actor);
  });
}
export async function products(db: Db, actor: Actor) {
  return db.execute(sql`SELECT sku,title,kind,resale_price(tenant,${actor.buyer},price,cost)::text as price,available,warranty_days AS "warrantyDays",
 ${offerForm} as form FROM offers o WHERE cost<=price and published AND NOT restricted AND tenant=${actor.tenant} ORDER BY title,sku`);
}

async function delivery(tx: Db, actor: Actor, purchase: Purchase, requestId: string) {
  const { id, sku, kind, title, price, state, group_id } = purchase;
  const order = { id, sku, kind, title, price, state, group_id };
  // 下单和查询分别通过 finish 与 FOR SHARE 持有订单行锁，随后以新快照核实冲正。
  const reversed = await tx.execute(
    sql`SELECT 1 FROM order_reversals WHERE tenant=${actor.tenant} AND order_id=${order.id}`
  );
  if (reversed.length) return { requestId, order: { ...order, state: 'revoked' }, delivery: null };
  const value =
    order.kind === 'card' ? await reveal(tx, actor.tenant, actor.buyer, order.id, 'reseller') : order.id;
  if (!value) throw new Conflict('CONFLICT');
  return { requestId, order, delivery: value };
}
export async function place(
  tx: Db,
  actor: Actor,
  input: { form?: FormAnswers; sku: string; expectedCents: string; requestId: string }
) {
  const order = await buy(tx, actor, input, 'reseller');
  if (
    (
      await tx.execute(
        sql`select from reseller_batches where tenant=${actor.tenant} and buyer=${actor.buyer} and request_id=${input.requestId}`
      )
    ).length
  )
    throw new Conflict('REQUEST_CHANGED');
  if (order.state !== 'reserved') {
    const prior = await read(tx, actor, input.requestId);
    if (!prior) throw new Conflict('CONFLICT');
    return prior;
  }
  const done = await finish(tx, actor, order.id, 'claimed', 'reseller');
  if (!done) throw new Conflict('CONFLICT');
  return delivery(tx, actor, done, input.requestId);
}
export async function read(tx: Db, actor: Actor, requestId: string) {
  const [order] = await tx.execute<Purchase>(sql`
 SELECT id,sku,kind,title,price::text,state,group_id FROM purchases
 WHERE tenant=${actor.tenant} AND buyer=${actor.buyer} AND channel='reseller' AND request_id=${requestId}
 FOR SHARE`);
  if (!order) return undefined;
  if (order.state !== 'claimed') return { requestId, order, delivery: null };
  return delivery(tx, actor, order, requestId);
}
