import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';

// 从订单独立推导应有凭证，覆盖缺失、多记、错户、借贷方向与金额。
export async function checkPurchases(db: PostgresJsDatabase, tenant: string) {
  return db.execute<{ event: string; expected: string | null; actual: string | null }>(sql`
 WITH expected AS (
 SELECT x.kind || ':' || p.id::text AS event,x.debit,x.credit,x.cents
 FROM purchases p CROSS JOIN LATERAL (VALUES
 ('reserve','wallet:' || p.buyer::text,'unearned',p.price,true),
 ('sale','unearned','sales',p.price,p.state='claimed'),
 ('cost','cost_of_sales','inventory',p.cost,p.state='claimed' AND p.cost>0),
 ('refund','unearned','wallet:' || p.buyer::text,p.price,p.state='refunded')
 ) AS x(kind,debit,credit,cents,required)
 WHERE p.tenant=${tenant} AND x.required
 ), actual AS (
 SELECT event,debit,credit,cents FROM ledger_entries
 WHERE tenant=${tenant} AND split_part(event,':',1) IN ('reserve','sale','cost','refund')
 )
 SELECT event,expected.cents::text AS expected,actual.cents::text AS actual
 FROM expected FULL JOIN actual USING (event)
 WHERE (expected.debit,expected.credit,expected.cents)
 IS DISTINCT FROM (actual.debit,actual.credit,actual.cents)
 ORDER BY event`);
}
