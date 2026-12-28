import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase as Db } from 'drizzle-orm/postgres-js';
import { walletPage } from '../finance/read.ts';
import { balance } from '../ledger/index.ts';
import { history } from './promotions.ts';

/** 会员首页按同一快照读取订单、钱包和未结工单，金额一律按分传递。 */
export function accountOverview(db: Db, actor: Parameters<typeof history>[1]) {
  const { tenant, buyer } = actor;
  return db.transaction(
    async (tx) => {
      const [counts] = await tx.execute(sql`
 select count(*)::int as total,
 coalesce(sum(p.price-coalesce(p.promo_cents,0)) filter(where p.created_at>=date_trunc('month',now(),'UTC') and p.state in ('reserved','claimed') and not exists(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id)),0)::text as spend,
 (count(*) filter(where p.state='claimed' and (select action from support_events where tenant=p.tenant and order_id=p.id order by revision desc limit 1)='message'
 and not exists(select 1 from order_reversals r where r.tenant=p.tenant and r.order_id=p.id))
 + (select count(*) from support_tickets t where t.tenant=${tenant} and t.buyer=${buyer} and t.topic<>'after_sale'
 and (select action from support_messages m where m.tenant=t.tenant and m.ticket_id=t.id order by revision desc limit 1)='message'))::int as open
 from purchases p where tenant=${tenant} and buyer=${buyer} and channel='store'`);
      const wallet = await balance(tx, tenant, `wallet:${buyer}`);
      const { lines } = await walletPage(tx, actor);
      const { orders } = await history(tx, actor, '', 1);
      return { counts, wallet: wallet.toString(), orders, lines };
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
}
