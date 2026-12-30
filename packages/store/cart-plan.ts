import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { type CartGroup, externalProviders, paymentRestriction } from '../contracts/payment-policy.ts';
import type { Actor } from './index.ts';

type Line = CartGroup['items'][number] & {
  bucket: string;
  payee: { id: string; providers: string[]; standby?: boolean } | null;
  form: boolean;
  supply: boolean;
  review: boolean;
};

function separate(item: Line): CartGroup['reason'] {
  if (item.form) return 'form';
  if (item.payee?.standby) return 'standby';
  if (item.supply) return 'supply';
  if (item.review) return 'review';
  if (!item.instant) return 'manual';
  if (item.payee && !item.payee.providers.includes('alipay')) return 'channel';
  return null;
}

// 只读预检，所有金额、履约规则、收款方和商户分组均来自同一条查询。
// 选品变动只需重新预检，真正支付仍会逐行锁定并校验原价和收款方。
export async function planCart(db: Db, { tenant, buyer }: Actor, skus: string[]) {
  const rows = await db.execute<Line>(sql`
    select o.sku,g.bucket,o.instant,p.price::text as price,collection_target(o.tenant,o.sku,p.price) as payee,
      coalesce((select jsonb_array_length(f.fields)>0 from purchase_forms f where f.tenant=o.tenant and f.sku=o.sku order by f.revision desc limit 1),false) as form,
      exists(select 1 from consignment_offers c where c.tenant=o.tenant and c.sku=o.sku)
        or exists(select 1 from supply_agreements a where a.retailer=o.tenant and a.sku=o.sku) as supply,
      coalesce((select l.units=1 or (l.review_cents>0 and l.review_cents<=p.price)
          from fulfillment_limits l where l.tenant=o.tenant order by l.version desc limit 1),false) as review
    from offers o join cart_merchant_groups(${tenant},array[${sql.join(
      skus.map((sku) => sql`${sku}::uuid`),
      sql`,`
    )}]) g on g.sku=o.sku
    cross join lateral (select retail_price(o.tenant,${buyer},o.price,o.cost,o.member_bps) as price) p
    join tenants t on t.tenant=o.tenant
    where o.tenant=${tenant} and not t.paused and saleable_stock(o.tenant,o.sku)>0
    order by o.sku`);
  const bins = new Map<string, Line[]>();
  for (const row of rows) {
    if (BigInt(row.price) < 1n || BigInt(row.price) > 99999999n) continue;
    const reason = separate(row);
    const key =
      reason && (row.payee || !['manual', 'review'].includes(reason))
        ? row.sku
        : [row.payee ? row.bucket : 'self', reason].join('/');
    const bin = bins.get(key) ?? [];
    bin.push(row);
    bins.set(key, bin);
  }
  const groups: CartGroup[] = [];
  for (const bin of bins.values()) {
    for (let first = 0; first < bin.length; ) {
      let total = 0n;
      const items: CartGroup['items'] = [];
      const line = bin[first];
      // 11 件分成 9+2，避免在十件上限处人为制造单笔。
      const size = bin.length - first === 11 ? 9 : 10;
      while (first < bin.length && items.length < size) {
        const { sku, price, instant } = bin[first];
        if (total + BigInt(price) > 99999999n) break;
        total += BigInt(price);
        items.push({ sku, price, instant });
        first++;
      }
      const reason = separate(line);
      groups.push({
        items,
        collector: line.payee?.id ?? null,
        reason: reason ?? (bin.length > items.length ? 'limits' : bins.size > 1 ? 'separate' : null),
        channels:
          reason || items.length < 2
            ? []
            : externalProviders.map((provider) => ({
                provider,
                reason: paymentRestriction(provider, total, { cart: true, collector: line.payee?.providers }),
              })),
      });
    }
  }
  return groups;
}
