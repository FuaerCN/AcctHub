import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { changes, edit } from '../sites/index.ts';
import { config, configure, TierError } from '../tiers/index.ts';

type Actor = { tenant: string; buyer: string };

export function report(db: Db, { tenant, buyer }: Actor) {
  return db.transaction(
    async (tx) => {
      const [account] = await tx.execute(sql`SELECT t.brand,t.slug,a.email,
 coalesce((p.rules->>'saas_allow_own_payment_global')::boolean,true) and coalesce(c.allow_payment,true) as allow_own_payment,
 coalesce((p.rules->>'saas_allow_private_products_global')::boolean,true) and coalesce(c.allow_private,true) as allow_private_products,
 coalesce(g.granted_at,(SELECT min(created_at) FROM tier_upgrades WHERE tenant=a.tenant AND buyer=a.buyer),a.registered_at) as since
 FROM accounts a JOIN tenants t USING(tenant) LEFT JOIN agent_grants g USING(tenant,buyer) LEFT JOIN branch_policy p USING(tenant) LEFT JOIN branch_controls c USING(tenant,buyer)
 WHERE tenant=${tenant} AND buyer=${buyer} AND a.role='agent' AND NOT a.suspended`);
      if (!account) return null;
      const [totals] = await tx.execute(sql`SELECT coalesce(sum(c.cents),0)::text as commission,
 coalesce(sum(p.price),0)::text as revenue,
 (SELECT coalesce(sum(reward),0)::text FROM tier_upgrades WHERE tenant=${tenant} AND parent=${buyer}) as bonus
 FROM commission_plan c JOIN purchases p ON (p.tenant,p.id)=(c.tenant,c.purchase)
 WHERE c.tenant=${tenant} AND c.beneficiary=${buyer} AND p.state='claimed'
 AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)`);
      const ledger = await tx.execute(sql`SELECT * FROM (
 SELECT c.purchase as id,c.cents::text as cents,c.depth,p.finished_at as at,'order' as kind
 FROM commission_plan c JOIN purchases p ON (p.tenant,p.id)=(c.tenant,c.purchase)
 WHERE c.tenant=${tenant} AND c.beneficiary=${buyer} AND c.cents>0 AND p.state='claimed'
 AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)
 UNION ALL
 SELECT request_id,reward::text,1,created_at,'tier' FROM tier_upgrades
 WHERE tenant=${tenant} AND parent=${buyer} AND reward>0
 ) entries ORDER BY at DESC,id LIMIT 100`);
      const recent = await tx.execute(sql`SELECT p.id,p.title,p.price::text,c.cents::text,p.channel,
 CASE WHEN EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id) THEN 'revoked' ELSE p.state END as state
 FROM commission_plan c JOIN purchases p ON (p.tenant,p.id)=(c.tenant,c.purchase)
 WHERE c.tenant=${tenant} AND c.beneficiary=${buyer} ORDER BY p.created_at DESC,p.id LIMIT 20`);
      const notices = await tx.execute(sql`SELECT * FROM (
 SELECT DISTINCT ON(id) id,title,body,presentation,published,kind,changed_at FROM shop_articles WHERE tenant=${tenant} ORDER BY id,version DESC
 ) latest WHERE published AND kind='notice' AND presentation->>'audience'='direct_downlines' ORDER BY changed_at DESC LIMIT 100`);
      const children =
        await tx.execute(sql`SELECT a.buyer,a.email,a.display_name,a.registered_at,a.suspended,r.bps,
 (select count(*)::integer from agent_relations where tenant=a.tenant AND parent=a.buyer) as children,
 (select coalesce(sum(cents),0)::text from tier_upgrades where tenant=a.tenant AND buyer=a.buyer) as upgraded,
 (select greatest(1,max(level),(select level from branch_controls where tenant=a.tenant and buyer=a.buyer)) from tier_upgrades where tenant=a.tenant AND buyer=a.buyer) as level,
 (select coalesce(sum(c.cents),0)::text from commission_plan c join purchases p on (p.tenant,p.id)=(c.tenant,c.purchase)
 where c.tenant=a.tenant and c.beneficiary=${buyer} and p.buyer=a.buyer and p.state='claimed'
 AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)) as commission,
 (select coalesce(sum(p.price),0)::text from commission_plan c join purchases p on (p.tenant,p.id)=(c.tenant,c.purchase)
 where c.tenant=a.tenant and c.beneficiary=${buyer} and p.buyer=a.buyer and p.state='claimed'
 AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)) as revenue
 FROM agent_relations r JOIN accounts a USING(tenant,buyer)
 WHERE r.tenant=${tenant} AND r.parent=${buyer} AND a.role='agent' ORDER BY a.email LIMIT 100`);
      const [counts] = await tx.execute(sql`WITH RECURSIVE down AS (
 SELECT buyer,1 depth FROM agent_relations WHERE tenant=${tenant} AND parent=${buyer}
 UNION ALL SELECT r.buyer,d.depth+1 FROM down d JOIN agent_relations r ON r.tenant=${tenant} AND r.parent=d.buyer WHERE d.depth<32)
 SELECT count(*)::int AS total,count(*) FILTER(WHERE depth=1)::int AS direct FROM down JOIN accounts a ON a.tenant=${tenant} AND a.buyer=down.buyer WHERE a.role='agent'`);
      const [popup] = await tx.execute(
        sql`select settings->>'downline_popup_title' as title,settings->>'downline_popup_content' as content,settings->>'downline_popup_frequency' as frequency,settings->>'downline_popup_version' as version from branch_preferences where tenant=${tenant} and settings->>'downline_popup_enabled'='true'`
      );
      return {
        account,
        totals,
        ledger,
        recent,
        notices,
        children,
        counts,
        popup: popup ? { ...popup, source_name: account.brand || account.slug } : null,
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export const filter = z.strictObject({
  q: z.string().trim().max(120).default(''),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.string().max(50).default('all'),
});
export function registry(
  db: Db,
  tenant: string,
  view: 'orders' | 'members',
  { q, page, limit, status }: z.infer<typeof filter>
) {
  const skip = (page - 1) * limit;
  const rows =
    view === 'orders'
      ? sql`SELECT * FROM (
 SELECT p.id,p.title,p.price::text,p.created_at,a.email,p.channel,c.order_id is not null as consigned,
 coalesce((select provider from checkout_payments where tenant=p.tenant and buyer=p.buyer and checkout_id=p.request_id and state='applied'),'balance') AS payment,
 CASE WHEN EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id) THEN 'revoked'
 WHEN p.state='reserved' AND EXISTS(SELECT 1 FROM fulfillment_reviews r LEFT JOIN fulfillment_approvals a USING(tenant,order_id) WHERE r.tenant=p.tenant AND r.order_id=p.id AND a.order_id IS NULL) THEN 'risk_review'
 WHEN p.state='reserved' AND c.order_id is not null AND EXISTS(SELECT 1 FROM checkouts h WHERE h.tenant=p.tenant AND h.buyer=p.buyer AND h.request_id=p.request_id AND h.supply_order IS NOT NULL) THEN 'supply_reserved'
 WHEN p.state='reserved' AND c.order_id is not null THEN 'awaiting_agent_funding' WHEN p.state='reserved' AND EXISTS(SELECT 1 FROM group_sales WHERE tenant=p.tenant AND id=p.group_id AND state='open') THEN 'grouping'
 WHEN p.state='reserved' THEN 'paid' WHEN p.state='claimed' THEN 'delivered' ELSE p.state END AS status,
 CASE WHEN p.state='claimed' AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)
 THEN (select coalesce(sum(cents),0)::text from commission_plan where tenant=p.tenant AND purchase=p.id) ELSE '0' END AS commission
 FROM purchases p JOIN accounts a USING(tenant,buyer) left join consignment_orders c on c.tenant=p.tenant and c.order_id=p.id WHERE p.tenant=${tenant}
 AND (strpos(lower(p.title),lower(${q}))>0 OR strpos(a.email,lower(${q}))>0 OR strpos(p.id::text,lower(${q}))>0)
 ) o WHERE (${status}='all' OR status=${status})`
      : sql`SELECT a.buyer as id,a.email,a.display_name,a.registered_at AS created_at,a.suspended,count(p.id)::integer AS orders,
 coalesce(sum(p.price-coalesce(p.promo_cents,0)) FILTER(WHERE p.state='claimed' AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id)),0)::text AS spent
 FROM accounts a LEFT JOIN purchases p USING(tenant,buyer) WHERE a.tenant=${tenant} AND a.role<>'admin'
 AND (strpos(a.email,lower(${q}))>0 OR strpos(lower(a.display_name),lower(${q}))>0)
 GROUP BY a.tenant,a.buyer`;
  return db.transaction(
    async (tx) => {
      const [record] = await tx.execute<{ total: number }>(
        sql`SELECT count(*)::integer as total FROM (${rows}) all_rows`
      );
      const items = await tx.execute(
        sql`SELECT * FROM (${rows}) filtered ORDER BY created_at DESC NULLS LAST,id LIMIT ${limit} OFFSET ${skip}`
      );
      return { total: record.total, page, limit, items };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

export const prefs = z.strictObject({
  revision: z.int().nonnegative().max(2147483646),
  settings: z.record(
    z.string().regex(/^[a-z0-9_]{1,64}$/),
    z.union([z.string().max(16000), z.boolean(), z.number()])
  ),
});
export const customization = z
  .discriminatedUnion('kind', [
    prefs.extend({ kind: z.literal('brand'), command: changes }),
    prefs.extend({ kind: z.literal('tier'), command: config }),
  ])
  .refine((x) => x.kind === 'tier' || x.command.type === 'brand');
class Stale extends Error {}
export async function customize(db: Db, actor: Actor, input: z.infer<typeof customization>) {
  try {
    return await db.transaction(async (tx) => {
      if (input.kind === 'brand') {
        if (!(await edit(tx, actor, input.command))) throw new Stale();
      } else await configure(tx, actor, input.command);
      const result = await updatePreferences(tx, actor.tenant, input);
      if (!result) throw new Stale();
      return result;
    });
  } catch (error) {
    if (error instanceof Stale || error instanceof TierError) return null;
    throw error;
  }
}
export async function preferences(db: Db, tenant: string) {
  const [row] = await db.execute(
    sql`SELECT revision,settings FROM branch_preferences WHERE tenant=${tenant}`
  );
  return row ?? { revision: 0, settings: {} };
}
export async function updatePreferences(
  db: Db,
  tenant: string,
  { settings, revision }: z.infer<typeof prefs>
) {
  const rows = await db.execute(sql`INSERT INTO branch_preferences(tenant,revision,settings)
 SELECT ${tenant},${revision + 1},${JSON.stringify(settings)}::jsonb WHERE ${revision}::integer=0 OR EXISTS(SELECT 1 FROM branch_preferences WHERE tenant=${tenant} AND revision=${revision})
 ON CONFLICT(tenant) DO UPDATE SET revision=excluded.revision,settings=branch_preferences.settings||excluded.settings
 WHERE branch_preferences.revision=${revision} RETURNING revision,settings`);
  return rows[0];
}

export async function sales(db: Db, tenant: string) {
  return db.execute(
    sql`SELECT p.sku,count(*)::int AS sales FROM purchases p WHERE p.tenant=${tenant} AND p.state='claimed' AND NOT EXISTS(SELECT 1 FROM order_reversals WHERE tenant=p.tenant AND order_id=p.id) GROUP BY p.sku`
  );
}
