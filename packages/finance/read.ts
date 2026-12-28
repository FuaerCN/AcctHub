import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { balance } from '../ledger/index.ts';
import { withdrawable } from './index.ts';
import { inspect } from './reconcile.ts';
import { outstanding } from './reversals.ts';

type Db = PostgresJsDatabase;

export function finance(db: Db, actor: { tenant: string; buyer: string; role?: string }) {
  const { tenant, buyer, role } = actor;
  const admin = role === 'admin';
  const account = `wallet:${buyer}`;
  return db.transaction(
    async (tx) => {
      const wallet = (await balance(tx, tenant, account)).toString();
      const withdrawals = await tx.execute(sql`
      SELECT w.id,a.email,w.cents::text,w.state,w.reference,p.state as gateway,w.buyer,w.request_id AS "requestId",w.created_at AS "createdAt",w.reviewed_at AS "reviewedAt",w.paid_at AS "paidAt",a.display_name AS "displayName",case when p.id is not null then 'gateway' when w.state='paid' then 'manual' end as channel
      FROM withdrawals w JOIN accounts a USING(tenant,buyer) LEFT JOIN payout_requests p ON p.tenant=w.tenant AND p.id=w.id
      WHERE w.tenant=${tenant} AND (${admin} OR w.buyer=${buyer})
      ORDER BY (w.state IN ('pending','approved')) DESC,w.created_at DESC,w.id LIMIT 100`);
      const data = {
        wallet,
        debt: (await outstanding(tx, tenant, buyer)).toString(),

        withdrawals,
        withdrawable: role === 'agent' ? (await withdrawable(tx, actor)).toString() : '0',
      };
      if (!admin) return data;
      const accounts = await tx.execute(sql`
      SELECT a.email,a.role,coalesce((select bps from reseller_rates where tenant=a.tenant and buyer=a.buyer order by version desc limit 1),0) as rate,a.suspended,a.action_version as version,a.password_hash='guest' as guest,p.email AS parent,coalesce(r.bps,0) AS bps FROM accounts a
      LEFT JOIN agent_relations r USING(tenant,buyer)
      LEFT JOIN accounts p ON p.tenant=a.tenant AND p.buyer=r.parent
      WHERE a.tenant=${tenant} ORDER BY a.email`);
      const tierIncome = await balance(tx, tenant, 'tier_income');
      const sales = await balance(tx, tenant, 'sales');
      const cost =
        -(await balance(tx, tenant, 'cost_of_sales')) -
        (await balance(tx, tenant, 'voucher_expense')) -
        (await balance(tx, tenant, 'warranty_cost')) -
        (await balance(tx, tenant, 'service_cost')) -
        (await balance(tx, tenant, 'promo_expense'));
      const commission = -(await balance(tx, tenant, 'commission'));
      const issues = (await inspect(tx, tenant)).count;
      return {
        ...data,
        accounts,
        report: {
          sales: sales.toString(),
          tierIncome: tierIncome.toString(),
          cost: cost.toString(),
          commission: commission.toString(),
          profit: (sales + tierIncome - cost - commission).toString(),
          issues,
        },
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}

/** 用事件号回查微秒级时间，避免浏览器毫秒舍入使相邻分录丢失。 */
export async function walletPage(
  db: Db,
  { tenant, buyer }: { tenant: string; buyer: string },
  before?: string
) {
  const account = `wallet:${buyer}`;
  const cursor = before
    ? sql`and (posted_at,event)<(select posted_at,event from ledger_entries
      where tenant=${tenant} and event=${before} and (debit=${account} or credit=${account}))`
    : sql``;
  const rows = await db.execute<{ event: string; at: string; delta: string }>(sql`
   select event,posted_at as at,delta::text from (
     (select event,posted_at,cents as delta from ledger_entries where tenant=${tenant} and credit=${account} ${cursor}
     order by posted_at desc,event desc limit 26)
     union all
     (select event,posted_at,-cents as delta from ledger_entries where tenant=${tenant} and debit=${account} ${cursor}
     order by posted_at desc,event desc limit 26)
   ) l order by posted_at desc,event desc limit 26`);
  return { lines: rows.slice(0, 25), next: rows.length > 25 ? rows[24].event : null };
}
