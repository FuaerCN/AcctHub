import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { withPlaintext } from '../keys/index.ts';
import { post, postingGate } from '../ledger/index.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';
import { activeKeys, cardKeys, fingerprint, lockCards, seal, secret } from './keyring.ts';

export const policyInput = z.strictObject({ sku: z.uuid(), enabled: z.boolean() });
export const prepurchaseInput = z.strictObject({
  requestId: z.uuid(),
  source: z.uuid(),
  branch: z.uuid(),
  sku: z.uuid(),
  quantity: z.int().min(1).max(500),
  cents: z.string().regex(/^[1-9]\d{0,11}$/),
});
type Input = z.infer<typeof prepurchaseInput>;

export async function changePrepurchase(db: Db, actor: Actor, input: z.infer<typeof policyInput>) {
  if (actor.role !== 'admin' || actor.duty) throw new Conflict('FORBIDDEN');
  return db.transaction(async (tx) => {
    const [item] = await tx.execute(sql`select 1 from offers where tenant=${actor.tenant} and sku=${input.sku}
    and kind='card' and service_days=0 and archived_at is null for update`);
    if (!item) throw new Conflict('NOT_FOUND');
    await tx.execute(sql`insert into prepurchase_policies(tenant,sku,actor,enabled)
    values(${actor.tenant},${input.sku},${actor.buyer},${input.enabled})
    on conflict(tenant,sku) do update set actor=excluded.actor,enabled=excluded.enabled,changed_at=clock_timestamp()`);
    return { ok: true };
  });
}

export async function prepurchaseOptions(db: Db, a: Actor) {
  const owner = a.role === 'admin' && !a.duty;
  if (!owner && a.role !== 'agent') throw new Conflict('FORBIDDEN');
  const sources = await db.execute(sql`select o.sku,o.title,coalesce(p.enabled,false) as enabled,
   least(o.available,(select count(*) from sellable_cards s join stock_cards c using(tenant,sku,id)
     where s.tenant=o.tenant and s.sku=o.sku and not exists(select from inventory_batches b where b.tenant=c.tenant and b.sku=c.sku and b.id=c.batch_id and b.transfer_id is not null)),500)::int as units,
   resale_price(o.tenant,${a.buyer},o.price,o.cost)::text as cents
   from offers o left join prepurchase_policies p using(tenant,sku)
   where o.tenant=${a.tenant} and o.kind='card' and o.service_days=0 and o.archived_at is null
   and (${owner} or (p.enabled and o.published and not o.restricted and o.price>=o.cost))
   order by o.title,o.sku`);
  const targets = owner
    ? []
    : await db.execute(sql`select b.branch,t.slug,o.sku,o.title,o.cost::text as cents
   from branches b join tenants t on t.tenant=b.branch join offers o on o.tenant=b.branch
   where b.parent=${a.tenant} and b.agent=${a.buyer} and not t.paused
   and o.kind='card' and o.service_days=0 and o.archived_at is null and o.price>=o.cost
   order by t.slug,o.title,o.sku`);
  const receipts = await db.execute(sql`select id,quantity,unit_cost::text as cents,source,sku,branch
    from prepurchase_receipts where tenant=${a.tenant} and (${owner} or agent=${a.buyer})
    order by acquired_at desc,id limit 10`);
  return { sources, targets, receipts };
}

// 只转移未使用、无到期日的普通卡。原卡永久退出可售集合，留下指纹防止供应商再次导入。
// 卡密只在同步回调中解封，分店独立计算指纹并用当前版本重封，不把明文带入 SQL 或异步调用。
async function moveCards(tx: Db, a: Actor, input: Input, id: string) {
  const { branch, source, sku, quantity, cents } = input;
  for (const tenant of [a.tenant, branch].sort()) await lockCards(tx, tenant);
  const cards = await tx.execute<{
    id: string;
    sealed: string;
    key_version: number;
    expiry: string | null;
    fingerprint: string;
  }>(sql`
    select s.expires_at::text as expiry,c.id::text,c.sealed,c.key_version,c.fingerprint from sellable_cards s join stock_cards c using(tenant,sku,id)
    where s.tenant=${a.tenant} and s.sku=${source} and not exists(select from inventory_batches b where b.tenant=c.tenant and b.sku=c.sku and b.id=c.batch_id and b.transfer_id is not null)
    order by s.expires_at nulls last,c.id limit ${quantity} for update of c`);
  if (cards.length !== quantity) throw new Conflict('SOLD_OUT');
  using keys = cardKeys();
  const { version, live } = await activeKeys(tx, branch, keys);
  const key = secret(keys, version);
  const hashes: string[] = [];
  const lots = new Map<string | null, { batch: string; count: number }>();
  const values = cards.map((card) => {
    const lot = lots.get(card.expiry) ?? { batch: lots.size ? randomUUID() : id, count: 0 };
    lot.count++;
    lots.set(card.expiry, lot);
    const sourceKey = secret(keys, card.key_version);
    return withPlaintext(sourceKey, `${a.tenant}:${source}`, card.sealed, (code) => {
      if (fingerprint(sourceKey, a.tenant, code) !== card.fingerprint) throw new Conflict('UNAVAILABLE');
      for (const v of live) hashes.push(fingerprint(secret(keys, v), branch, code));
      return sql`(${branch},${sku},${lot.batch},${version},${fingerprint(key, branch, code)},${seal(key, branch, sku, code)})`;
    });
  });
  const [duplicate] = await tx.execute(sql`select 1 from stock_cards where tenant=${branch}
    and fingerprint in (${sql.join(
      hashes.map((hash) => sql`${hash}`),
      sql`,`
    )}) limit 1`);
  if (duplicate) throw new Conflict('DUPLICATE');
  const batches = Array.from(
    lots,
    ([expiry, lot]) => sql`(${branch},${sku},${lot.batch},'预采购',${lot.count},${cents},${expiry},${id})`
  );
  await tx.execute(
    sql`insert into inventory_batches(tenant,sku,id,source,quantity,unit_cost,expires_at,transfer_id) values ${sql.join(batches, sql`,`)}`
  );
  await tx.execute(sql`update stock_cards set removed_at=clock_timestamp(),removed_by=${a.buyer}
    where tenant=${a.tenant} and sku=${source} and id in (${sql.join(
      cards.map((c) => sql`${c.id}`),
      sql`,`
    )})`);
  await tx.execute(sql`insert into stock_cards(tenant,sku,batch_id,key_version,fingerprint,sealed)
    values ${sql.join(values, sql`,`)}`);
}

export function prepurchase(db: Db, a: Actor, input: Input) {
  return db.transaction(async (tx) => {
    if (a.role !== 'agent') throw new Conflict('FORBIDDEN');
    const { tenant, buyer } = a;
    const { requestId, source, branch, sku, quantity, cents } = input;
    // 先锁定代理账户。重复请求即使在撤销授权后也返回原收货批次。
    const [agent] = await tx.execute(sql`select 1 from accounts where tenant=${tenant} and buyer=${buyer}
       and role='agent' and not suspended for update`);
    if (!agent) throw new Conflict('FORBIDDEN');
    const [existing] = await tx.execute<{ id: string; matches: boolean }>(sql`select id,
       (branch=${branch} and sku=${sku} and source=${source} and unit_cost=${cents} and quantity=${quantity}) as matches
       from prepurchase_receipts where tenant=${tenant} and agent=${buyer} and request_id=${requestId}`);
    if (existing) {
      if (!existing.matches) throw new Conflict('REQUEST_CHANGED');
      return { id: existing.id };
    }
    const [pair] = await tx.execute(sql`select 1 from branches b
      join tenants p on p.tenant=b.parent join tenants t on t.tenant=b.branch
      left join branch_controls c on c.tenant=b.parent and c.buyer=b.agent
      left join branch_policy g on g.tenant=b.parent
      where b.parent=${tenant} and b.agent=${buyer} and b.branch=${branch}
      and not p.paused and not t.paused and coalesce(c.allow_private,true)
      and coalesce((g.rules->>'saas_allow_private_products_global')::boolean,true) for share of p,t`);
    if (!pair) throw new Conflict('FORBIDDEN');
    for (const book of [tenant, branch].sort()) await tx.execute(sql`${postingGate(book)}`);
    const [target] = await tx.execute(sql`select 1 from offers where tenant=${branch} and sku=${sku}
      and kind='card' and service_days=0 and archived_at is null and cost=${cents} and price>=cost for update`);
    if (!target) throw new Conflict('STALE');
    const [item] = await tx.execute<{
      cost: string;
      available: number;
    }>(sql`select cost::text,available from offers
      where tenant=${tenant} and sku=${source} and kind='card' and service_days=0 and published
      and not restricted and cost<=price and resale_price(tenant,${buyer},price,cost)=${cents} for update`);
    if (!item) throw new Conflict('STALE');
    const [allowed] = await tx.execute(
      sql`select 1 from prepurchase_policies where tenant=${tenant} and sku=${source} and enabled`
    );
    if (!allowed) throw new Conflict('FORBIDDEN');
    if (item.available < quantity) throw new Conflict('SOLD_OUT');
    const id = randomUUID();
    const amount = BigInt(quantity) * BigInt(cents);

    if (BigInt(item.cost) > 0n)
      await post(
        tx,
        tenant,
        `wholesale_cost:${id}`,
        'cost_of_sales',
        'inventory',
        BigInt(quantity) * BigInt(item.cost)
      );
    await post(tx, branch, `procure:${id}`, 'inventory', 'owner_funding', amount);
    await moveCards(tx, a, input, id);
    await tx.execute(
      sql`update offers set available=available-${quantity},version=version+1 where tenant=${tenant} and sku=${source}`
    );
    await tx.execute(
      sql`update offers set available=available+${quantity},version=version+1 where tenant=${branch} and sku=${sku}`
    );
    await tx.execute(sql`insert into prepurchase_receipts(tenant,agent,request_id,branch,sku,source,id,quantity,unit_cost,source_cost)
      values(${tenant},${buyer},${requestId},${branch},${sku},${source},${id},${quantity},${cents},${item.cost})`);
    await post(tx, tenant, `wholesale:${id}`, `wallet:${buyer}`, 'sales', amount);
    return { id };
  });
}
