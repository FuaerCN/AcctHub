import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { paymentRestriction } from '../contracts/payment-policy.ts';
import { Conflict } from './conflict.ts';
import type { Actor } from './index.ts';

// 按需诊断单件标价；不为预览锁库存、收款或向外部供应商下单。
export async function listingReadiness(
  db: Db,
  actor: Actor,
  sku: string,
  methods: readonly string[],
  readFile: (tenant: string, digest: string) => Promise<unknown>
) {
  if (actor.role !== 'admin' || actor.duty) throw new Conflict('FORBIDDEN');
  const { tenant } = actor;
  const [r] = await db.execute<{
    published: boolean;
    archived: boolean;
    paused: boolean;
    blocked: boolean;
    instant: boolean;
    price: string;
    cost: string;
    fee: string;
    restricted: boolean;
    guest: boolean;
    agreement: boolean;
    valid: boolean;
    available: number;
    physical: number;
    funded: number;
    held: number;
    cards: number | null;
    expiring: number;
    digest: string | null;
    collectors: string[] | null;
    external: boolean;
    capital: string | null;
    required: string;
  }>(sql`with item as (
 select o.*,t.paused,o.archived_at is not null as archived,listing_fee(o.tenant,o.sku,o.price) as fee,
    collection_target(o.tenant,o.sku,o.price) as collector,
    coalesce(gp.enabled,gs.enabled,true) and not o.restricted and not exists(select from guest_branch_limits l where l.tenant=o.tenant) as guest,
    coalesce(lp.mode='blocked',false) as blocked,
    (a.id is not null or c.sku is not null) as agreement,
    (a.id is null or (a.state='active' and a.expires>now() and a.cents=o.cost and a.used<a.units and o.instant and o.variant=a.variant and o.warranty_days>=a.warranty))
     and (c.sku is null or (o.instant and o.cost=c.cents)) as valid,
    c.sku is not null as external,
    coalesce(a.cents,c.cents,0) as procurement,
    case when b.branch is not null then shop_capacity(b.parent,b.agent,b.branch)
         when a.id is not null then shop_capacity(o.tenant,a.recipient,o.tenant) end as capital,
    (select count(*)::int from checkouts where tenant=o.tenant and sku=o.sku and state='pending') as held,
    (select digest from asset_rules where tenant=o.tenant and sku=o.sku order by revision desc limit 1) as digest
 from offers o join tenants t using(tenant)
 left join branches b on b.branch=o.tenant
 left join listing_policies lp on lp.branch=o.tenant
 left join guest_products gp on gp.tenant=o.tenant and gp.sku=o.sku
 left join guest_settings gs on gs.tenant=o.tenant
 left join supply_agreements a on a.retailer=o.tenant and a.sku=o.sku
 left join consignment_offers c on c.tenant=o.tenant and c.sku=o.sku
 where o.tenant=${tenant} and o.sku=${sku}
 )
 select published,archived,paused,blocked,instant,price::text,cost::text,fee::text,restricted,guest,agreement,valid,external,
   available,held,digest,capital::text,(procurement+fee)::text as required,collector->'providers' as collectors,
   case when published and not restricted then supply_capacity(tenant,sku,false) else available end as physical,
   case when published and not restricted then saleable_stock(tenant,sku) else available end as funded,
   case when kind='card' then (select count(*)::int from sellable_cards where tenant=item.tenant and sku=item.sku) end as cards,
   (select count(*)::int from sellable_cards where tenant=item.tenant and sku=item.sku and expires_at<=now()+interval '7 days') as expiring
 from item`);
  if (!r) throw new Conflict('NOT_FOUND');
  const reasons: string[] = [],
    warnings: string[] = [];
  if (r.archived || r.blocked || r.paused) reasons.push('unavailable');
  if (!r.published) warnings.push('review');
  if (BigInt(r.price) - BigInt(r.cost) < BigInt(r.fee)) reasons.push('loss');
  if (!r.valid || (r.agreement && r.physical === 0 && r.available > 0)) reasons.push('source');
  const stock = r.cards === null ? r.physical : Math.min(r.physical, Math.max(0, r.cards - r.held));
  if (!stock) reasons.push('emptyStock');
  if (r.cards !== null && r.cards !== r.available + r.held) reasons.push('recount');
  if (r.expiring) warnings.push('nearExpiry');
  const required = BigInt(r.required);
  const funds = r.capital !== null && !r.collectors && required > 0n ? BigInt(r.capital) / required : null;
  const capacity = Math.max(
    0,
    Math.min(stock, r.funded, funds === null ? stock : Number(funds > BigInt(stock) ? BigInt(stock) : funds))
  );
  if (stock && capacity < stock) (capacity ? warnings : reasons).push('capital');
  if (r.digest) {
    try {
      await readFile(tenant, r.digest);
    } catch {
      reasons.push('file');
    }
  }
  const external = (r.collectors ?? methods).some(
    (m) =>
      !paymentRestriction(m.split('_')[0], BigInt(r.price), {
        collector: r.collectors ?? undefined,
        walletOnly: r.restricted,
      })
  );
  if (!external && (r.guest || r.external || r.collectors))
    (r.external || r.collectors ? reasons : warnings).push('payment');
  return {
    status: reasons.length ? 'stop' : warnings.length ? 'risk' : 'ready',
    reasons,
    warnings,
    held: r.held,
    expiring: r.expiring,
    stock,
    capacity: reasons.length ? 0 : capacity,
    guest: r.guest && external,
    instant: r.instant,
    fee: r.fee,
  };
}
