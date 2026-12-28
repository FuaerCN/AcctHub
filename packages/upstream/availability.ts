import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { budget } from './budget.ts';
import { routeState, sources } from './index.ts';
import { funds, permitted, products, remoteProduct } from './protocol.ts';

export async function availability(db: Db, tenant: string) {
  const { settings, active } = await routeState(db, tenant);
  const providers = sources(tenant).filter(
    (s) => !settings.some((item) => item.source === s.id && !item.enabled)
  );
  const stock = await Promise.all(
    providers.map(async (source) => {
      const [wallet, items] = await Promise.all([funds(source), products(source)]);
      return { source, wallet, items };
    })
  );
  const snapshot = await budget(db, tenant);
  const local = await db.execute<{ sku: string; cost: string; available: number; held: boolean }>(sql`
 select sku,cost::text,available,exists(select 1 from upstream_orders u where u.tenant=o.tenant and u.sku=o.sku and state in ('unknown','review')) as held
 from offers o where tenant=${tenant} and kind='card'`);
  const rows = active.map(({ sku, choices }) => {
    const item = local.find((r) => r.sku === sku);
    if (!item || item.held || item.cost === '0') return { sku, local: item?.available ?? 0, purchasable: 0 };
    const seen = new Set<string>();
    let count = 0n;
    for (const { source, wallet, items } of stock) {
      if (!wallet || !items) continue;
      let units = 0n;
      for (const choice of choices) {
        if (choice.source !== source.id) continue;
        const remoteSku = remoteProduct(source.protocol, choice.remoteSku);
        const offer = items.find((i) => i.sku === remoteSku && i.price === item.cost);
        const key = `${source.origin}/${remoteSku}`;
        if (!offer || seen.has(key) || !permitted(source, choice.remoteSku, item.cost)) continue;
        seen.add(key);
        units += BigInt(offer.available);
      }
      const affordable = BigInt(wallet) / BigInt(item.cost);
      count += units < affordable ? units : affordable;
    }
    const quota = BigInt(snapshot.remaining) / BigInt(item.cost);
    return { sku, local: item.available, purchasable: Number(count < quota ? count : quota) };
  });
  return {
    rows,
    sources: stock.map(({ source, wallet, items }) => ({
      source: source.id,
      protocol: source.protocol,
      wallet,
      loaded: items !== null,
    })),
  };
}
