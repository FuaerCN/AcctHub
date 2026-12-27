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
      const lines = await tx.execute(sql`
      SELECT event,(CASE WHEN credit=${account} THEN cents ELSE -cents END)::text AS delta,posted_at AS at
      FROM ledger_entries WHERE tenant=${tenant} AND (debit=${account} OR credit=${account})
      ORDER BY posted_at DESC,event LIMIT 100`);
      const withdrawals = await tx.execute(sql`
      SELECT w.id,a.email,w.cents::text,w.state,w.reference
      FROM withdrawals w JOIN accounts a USING(tenant,buyer)
      WHERE w.tenant=${tenant} AND (${admin} OR w.buyer=${buyer})
      ORDER BY (w.state IN ('pending','approved')) DESC,w.created_at DESC,w.id LIMIT 100`);
      const data = {
        wallet,
        debt: (await outstanding(tx, tenant, buyer)).toString(),
        lines,
        withdrawals,
        withdrawable: role === 'agent' ? (await withdrawable(tx, actor)).toString() : '0',
      };
      if (!admin) return data;
      const accounts = await tx.execute(sql`
      SELECT a.email,a.role,p.email AS parent,coalesce(r.bps,0) AS bps FROM accounts a
      LEFT JOIN agent_relations r USING(tenant,buyer)
      LEFT JOIN accounts p ON p.tenant=a.tenant AND p.buyer=r.parent
      WHERE a.tenant=${tenant} ORDER BY a.email`);
      const sales = await balance(tx, tenant, 'sales');
      const cost =
        -(await balance(tx, tenant, 'cost_of_sales')) -
        (await balance(tx, tenant, 'voucher_expense')) -
        (await balance(tx, tenant, 'warranty_cost'));
      const commission = -(await balance(tx, tenant, 'commission'));
      const issues = (await inspect(tx, tenant)).count;
      return {
        ...data,
        accounts,
        report: {
          sales: sales.toString(),
          cost: cost.toString(),
          commission: commission.toString(),
          profit: (sales - cost - commission).toString(),
          issues,
        },
      };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
