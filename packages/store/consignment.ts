import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { type Actor, buy, Conflict, finish } from './index.ts';

export const agreement = z.strictObject({
  units: z.int().min(1).max(10000),
  sku: z.uuid(),
  source: z.uuid(),
  cents: z.string().regex(/^[1-9]\d{0,11}$/),
});
// 只允许父店的开店代理授权。绑定新建的即时授权商品，禁止追溯已有成交或预留。
export function authorizeSupply(db: Db, actor: Actor, input: z.infer<typeof agreement>) {
  return db.transaction(async (tx) => {
    if (actor.role !== 'agent') throw new Conflict('FORBIDDEN');
    const [pair] = await tx.execute<{
      branch: string;
    }>(sql`select b.branch from branches b join offers o on o.tenant=b.branch and o.sku=${input.sku}
 join offers s on s.tenant=b.parent and s.sku=${input.source}
 where b.parent=${actor.tenant} and b.agent=${actor.buyer} and o.kind='license' and o.instant and o.available=${input.units} and o.cost=${input.cents}
 and s.kind='license' and s.published and not s.restricted and resale_price(s.tenant,b.agent,s.price,s.cost)=${input.cents} for update of o,s`);
    if (!pair) throw new Conflict('INVALID');
    const rows =
      await tx.execute(sql`insert into consignment_offers(tenant,sku,parent,agent,source,cents,max_units)
 select ${pair.branch}::uuid,${input.sku}::uuid,${actor.tenant}::uuid,${actor.buyer}::uuid,${input.source}::uuid,${input.cents}::bigint,${input.units}::int
 where not exists(select 1 from purchases where tenant=${pair.branch} and sku=${input.sku})
 and not exists(select 1 from checkouts where tenant=${pair.branch} and sku=${input.sku} and state='pending')
 on conflict do nothing returning sku`);
    if (!rows.length) throw new Conflict('CONFLICT');
    return { ok: true };
  });
}

// 锁定分店订单后再向父店采购。任何一方交付失败都回滚父店扣款与两边的交付。
export function fund(db: Db, id: string, owner: { tenant: string; buyer: string }, automatic = false) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{
      tenant: string;
      buyer: string;
      parent: string;
      agent: string;
      source: string;
      cents: string;
      state: string;
      supplier_order: string | null;
    }>(sql`
 select p.tenant,p.buyer,s.parent,s.agent,s.source,s.cents::text,p.state,c.supplier_order from purchases p
 join consignment_orders c on c.tenant=p.tenant and c.order_id=p.id and c.sku=p.sku
 join consignment_offers s on s.tenant=c.tenant and s.sku=c.sku
 join branches b on b.branch=p.tenant and b.parent=s.parent and b.agent=s.agent
 join accounts a on a.tenant=b.parent and a.buyer=b.agent and a.role='agent' and not a.suspended
 join checkout_payments t on t.tenant=p.tenant and t.buyer=p.buyer and t.checkout_id=p.request_id and t.state='applied'
 where p.id=${id} and p.cost=s.cents and p.instant and p.kind='license'
 and ${automatic ? sql`p.tenant=${owner.tenant} and p.buyer=${owner.buyer}` : sql`s.parent=${owner.tenant} and s.agent=${owner.buyer}`}
 for update of p,c`);
    if (!row) throw new Conflict('FORBIDDEN');
    if (row.state === 'claimed' && row.supplier_order) return { ok: true, status: 'delivered' };
    if (row.state !== 'reserved' || row.supplier_order) throw new Conflict('ORDER_FINAL');
    const supplier = { tenant: row.parent, buyer: row.agent };
    const order = await buy(
      tx,
      supplier,
      { requestId: randomUUID(), sku: row.source, expectedCents: row.cents },
      'reseller'
    );
    if (order.kind !== 'license') throw new Conflict('STALE');
    await finish(tx, supplier, order.id, 'claimed', 'reseller');
    await tx.execute(
      sql`update consignment_orders set supplier_order=${order.id} where tenant=${row.tenant} and order_id=${id}`
    );
    await finish(tx, { tenant: row.tenant, buyer: row.buyer }, id, 'claimed');
    return { ok: true, status: 'delivered' };
  });
}
