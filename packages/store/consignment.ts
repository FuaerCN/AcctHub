import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { atSupplier } from '../database/scope.ts';
import { type Actor, buy, Conflict, finish } from './index.ts';

export const agreement = z.strictObject({
  branch: z.uuid(),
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
 where b.branch=${input.branch} and b.parent=${actor.tenant} and b.agent=${actor.buyer} and o.kind='license' and o.instant and o.available=${input.units} and o.cost=${input.cents}
 and s.kind='license' and s.published and not s.restricted and resale_price(s.tenant,b.agent,s.price,s.cost)=${input.cents} for update of o,s`);
    if (!pair) throw new Conflict('INVALID');
    const rows =
      await tx.execute(sql`insert into consignment_offers(tenant,sku,parent,agent,source,cents,max_units)
 select ${pair.branch}::uuid,${input.sku}::uuid,${actor.tenant}::uuid,${actor.buyer}::uuid,${input.source}::uuid,${input.cents}::bigint,${input.units}::int
 where not exists(select 1 from purchases where tenant=${pair.branch} and sku=${input.sku})
 and not exists(select 1 from supply_agreements where (retailer=${pair.branch} and sku=${input.sku})
    or (retailer=${actor.tenant} and sku=${input.source})
    or (supplier=${pair.branch} and source=${input.sku} and state<>'ended'))
 and not exists(select 1 from checkouts where tenant=${pair.branch} and sku=${input.sku} and state='pending')
 on conflict do nothing returning sku`);
    if (!rows.length) throw new Conflict('CONFLICT');
    return { ok: true };
  });
}

export async function reserveSupply(
  tx: Db,
  tenant: string,
  sku: string,
  cost: string,
  instant: boolean,
  fromCollection: boolean,
  collector?: string | null
) {
  const [s] = await tx.execute<{
    parent: string;
    agent: string;
    source: string;
    cents: string;
    max_units: number;
  }>(
    sql`select parent,agent,source,cents::text,max_units from consignment_offers where tenant=${tenant} and sku=${sku}`
  );
  if (!s) return null;
  if (!instant || s.cents !== cost) throw new Conflict('STALE');
  const [used] = await tx.execute<{ n: number }>(
    sql`select ((select count(*) from checkouts where tenant=${tenant} and sku=${sku} and state='pending')+(select count(*) from consignment_orders c join purchases p on p.tenant=c.tenant and p.id=c.order_id where c.tenant=${tenant} and c.sku=${sku} and p.state<>'refunded'))::int n`
  );
  if (used.n >= s.max_units) throw new Conflict('SOLD_OUT');
  return atSupplier(tx, tenant, { sku, ...s }, async (db) => {
    const [agent] = await db.execute(
      sql`select 1 from accounts a left join branch_policy p using(tenant) left join branch_controls c using(tenant,buyer)
where a.tenant=${s.parent} and a.buyer=${s.agent} and a.role='agent' and not a.suspended
and (${collector === s.parent} or (coalesce((p.rules->>'saas_allow_own_payment_global')::boolean,true) and coalesce(c.allow_payment,true))) for share of a`
    );
    if (!agent) throw new Conflict('STALE');
    const order = await buy(
      db,
      { tenant: s.parent, buyer: s.agent },
      {
        requestId: randomUUID(),
        sku: s.source,
        expectedCents: s.cents,
        procurementBranch: tenant,
        fromCollection,
      },
      'reseller'
    );
    if (order.kind !== 'license' || order.state !== 'reserved') throw new Conflict('STALE');
    return order.id;
  });
}

export async function releaseSupply(tx: Db, tenant: string, buyer: string, request: string) {
  const [s] = await tx.execute<{
    parent: string;
    agent: string;
    source: string;
    sku: string;
    supply_order: string;
  }>(
    sql`select h.sku,s.source,s.parent,s.agent,h.supply_order from checkouts h join consignment_offers s using(tenant,sku) where h.tenant=${tenant} and h.buyer=${buyer} and h.request_id=${request} and h.supply_order is not null`
  );
  if (
    s &&
    !(await atSupplier(tx, tenant, s, (db) =>
      finish(db, { tenant: s.parent, buyer: s.agent }, s.supply_order, 'refunded', 'reseller')
    ))
  )
    throw new Conflict('STALE');
}

// 收款和重试只核销同一张预留采购单。
export function deliverSupply(
  db: Db,
  id: string,
  owner: { tenant: string; buyer: string },
  automatic = false
) {
  return db.transaction(async (tx) => {
    const [row] = await tx.execute<{
      tenant: string;
      buyer: string;
      parent: string;
      agent: string;
      state: string;
      supplier_order: string | null;
      supply_order: string;
    }>(sql`
 select p.tenant,p.buyer,s.parent,s.agent,p.state,c.supplier_order,h.supply_order from purchases p join checkouts h on h.tenant=p.tenant and h.buyer=p.buyer and h.request_id=p.request_id
 join consignment_orders c on c.tenant=p.tenant and c.order_id=p.id and c.sku=p.sku
 join consignment_offers s on s.tenant=c.tenant and s.sku=c.sku
 join branches b on b.branch=p.tenant and b.parent=s.parent and b.agent=s.agent
 join accounts a on a.tenant=b.parent and a.buyer=b.agent and a.role='agent' and not a.suspended
 join checkout_payments t on t.tenant=p.tenant and t.buyer=p.buyer and t.checkout_id=p.request_id and t.state='applied'
 where h.supply_order is not null and p.id=${id} and p.cost=s.cents and p.instant and p.kind='license'
 and ${automatic ? sql`p.tenant=${owner.tenant} and p.buyer=${owner.buyer}` : sql`s.parent=${owner.tenant} and s.agent=${owner.buyer}`}
 for update of p,c`);
    if (!row) throw new Conflict('FORBIDDEN');
    if (row.state === 'claimed' && row.supplier_order) return { ok: true, status: 'delivered' };
    if (row.state !== 'reserved' || row.supplier_order) throw new Conflict('ORDER_FINAL');
    const supplier = { tenant: row.parent, buyer: row.agent };
    if (!(await finish(tx, supplier, row.supply_order, 'claimed', 'reseller'))) throw new Conflict('STALE');
    await tx.execute(
      sql`update consignment_orders set supplier_order=${row.supply_order} where tenant=${row.tenant} and order_id=${id}`
    );
    await finish(tx, { tenant: row.tenant, buyer: row.buyer }, id, 'claimed');
    return { ok: true, status: 'delivered' };
  });
}
