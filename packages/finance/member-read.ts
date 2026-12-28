import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { z } from 'zod';
import { walletPage } from './read.ts';

export const memberQuery = z.strictObject({
  q: z
    .string()
    .trim()
    .toLowerCase()
    .max(254)
    .refine((v) => !v.includes('\0'))
    .default(''),
  role: z.enum(['all', 'member', 'admin', 'agent']).default('all'),
  status: z.enum(['all', 'active', 'suspended']).default('all'),
  page: z.coerce.number().int().min(1).max(100000).default(1),
  size: z.coerce.number().int().min(1).max(100).default(20),
});

const snapshot = { isolationLevel: 'repeatable read', accessMode: 'read only' } as const;
const balances = sql`left join ledger_balances w on w.tenant=a.tenant::text and w.account='wallet:'||a.buyer
 left join ledger_balances b on b.tenant=a.tenant::text and b.account='promo:'||a.buyer`;
const sources = sql`('topup','voucher','epay','alipay','usdt')`;

/** 汇总保持全店口径，筛选只影响列表与分页总数。 */
export function directory(
  db: Db,
  tenant: string,
  { q, role, status, page, size }: z.infer<typeof memberQuery>
) {
  return db.transaction(async (tx) => {
    const match = sql`a.tenant=${tenant} and (${role}='all' or a.role=${role})
      and (${status}='all' or a.suspended=${status === 'suspended'})
      and (strpos(a.email,${q})>0 or strpos(lower(a.display_name),${q})>0 or a.buyer::text=${q})`;
    const [summary] = await tx.execute(sql`select count(*)::int as users,
      count(*) filter(where a.role='member')::int as members,
      count(*) filter(where a.role='agent')::int as agents,
      count(*) filter(where ${match})::int as total,
      coalesce(sum(w.cents),0)::text as wallet,coalesce(sum(b.cents),0)::text as promo
      from accounts a ${balances} where a.tenant=${tenant}`);
    const rows = await tx.execute(sql`with selected as (
      select a.tenant,a.buyer,a.email,a.display_name,a.registered_at,a.role,a.suspended,a.action_version as version from accounts a
      where ${match} order by a.email limit ${size} offset ${(page - 1) * size}
    )
    select a.buyer,a.email,a.display_name,a.registered_at,a.role,a.suspended,a.version,
      coalesce(w.cents,0)::text as wallet,coalesce(b.cents,0)::text as promo,
      (select reason from member_actions m where m.tenant=a.tenant and m.buyer=a.buyer
       and action in ('freeze','resume') order by m.version desc limit 1) as note,
      (select coalesce(sum(cents),0)::text from ledger_entries
       where tenant=a.tenant::text and credit='wallet:'||a.buyer and split_part(event,':',1) in ${sources}) as recharged,
      totals.orders,totals.spent
    from selected a ${balances}
    cross join lateral (
      select count(*)::int as orders,
        coalesce(sum(p.price-p.promo_cents) filter(where p.state in ('reserved','claimed') and
        not exists(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id)),0)::text as spent
      from purchases p where p.tenant=a.tenant and p.buyer=a.buyer and p.channel='store'
    ) totals order by a.email`);
    return { summary, rows };
  }, snapshot);
}

export function memberWallet(db: Db, tenant: string, buyer: string) {
  return db.transaction(async (tx) => {
    const [account] =
      await tx.execute(sql`select a.email,a.display_name,coalesce(w.cents,0)::text as wallet,coalesce(b.cents,0)::text as promo
       from accounts a ${balances} where a.tenant=${tenant} and a.buyer=${buyer}`);
    if (!account) return null;
    const { lines, next } = await walletPage(tx, { tenant, buyer });
    if (next) lines.push(...(await walletPage(tx, { tenant, buyer }, next)).lines);
    return { account, lines };
  }, snapshot);
}

export function cashflows(db: Db, tenant: string) {
  return db.transaction(async (tx) => {
    const tiers = await tx.execute(sql`select u.request_id as id,u.buyer,a.email,p.email as parent,u.level,
        u.cents::text,u.reward::text,u.created_at as at
      from tier_upgrades u join accounts a using(tenant,buyer)
      left join accounts p on p.tenant=u.tenant and p.buyer=u.parent
      where u.tenant=${tenant} order by u.created_at desc,u.request_id limit 100`);
    const deposits = await tx.execute(sql`select l.event,l.cents::text,l.posted_at as at,a.email
      from ledger_entries l join accounts a on a.tenant::text=l.tenant and l.credit='wallet:'||a.buyer
      where a.tenant=${tenant} and l.tenant=${tenant} and split_part(l.event,':',1) in ${sources}
      order by l.posted_at desc,l.event desc limit 100`);
    return { tiers, deposits };
  }, snapshot);
}
