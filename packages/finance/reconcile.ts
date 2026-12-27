import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { reconcile } from '../ledger/index.ts';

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

async function checkFinance(db: PostgresJsDatabase, tenant: string) {
  return db.execute(sql`
  WITH expected AS (
    SELECT 'commission:'||p.id||':'||c.beneficiary AS event, 'commission' AS debit,
      'wallet:'||c.beneficiary AS credit, c.cents
    FROM commission_plan c JOIN purchases p ON p.tenant=c.tenant AND p.id=c.purchase
    WHERE p.tenant=${tenant} AND p.state='claimed' AND c.cents>0
    UNION ALL
    SELECT x.kind||':'||w.id, x.debit,x.credit,w.cents
    FROM withdrawals w CROSS JOIN LATERAL (VALUES
      ('withdraw','wallet:'||w.buyer,'payout_pending',true),
      ('reject','payout_pending','wallet:'||w.buyer,w.state='rejected'),
      ('paid','payout_pending','cash',w.state='paid')
    ) x(kind,debit,credit,required) WHERE w.tenant=${tenant} AND x.required
    UNION ALL
    SELECT 'voucher:'||digest, 'voucher_expense', 'wallet:'||redeemed_by,cents
    FROM vouchers WHERE tenant=${tenant} AND redeemed_by IS NOT NULL
    UNION ALL
    SELECT 'warranty:'||order_id||':'||revision, 'warranty_cost','inventory',replacement_cost
    FROM support_events WHERE tenant=${tenant} AND action='replace' AND replacement_cost>0
    UNION ALL
    SELECT 'upstream:'||request_id,'inventory','upstream_wallet',cents FROM upstream_orders WHERE tenant=${tenant} AND state='imported'
    UNION ALL
    SELECT 'topup:'||id,'stripe_clearance','wallet:'||buyer,cents
    FROM topups WHERE tenant=${tenant} AND state='paid'
    UNION ALL
    SELECT x.kind||':'||r.topup,x.debit,x.credit,r.cents
    FROM stripe_returns r CROSS JOIN LATERAL (VALUES
      ('return_hold','wallet:'||r.buyer,'stripe_refund_pending',true),
      ('return_paid','stripe_refund_pending','stripe_clearance',r.state='succeeded'),
      ('return_release','stripe_refund_pending','wallet:'||r.buyer,r.state='failed')
    ) x(kind,debit,credit,required) WHERE r.tenant=${tenant} AND x.required
    UNION ALL
    SELECT 'alipay:'||id,'alipay_clearance','wallet:'||buyer,cents
    FROM alipay_topups WHERE tenant=${tenant} AND state='paid'
    UNION ALL
    SELECT 'adjust:'||request_id,case when action='credit' then 'wallet_adjustments' else 'wallet:'||buyer end,
      case when action='credit' then 'wallet:'||buyer else 'wallet_adjustments' end,cents
    FROM member_actions WHERE tenant=${tenant} AND action IN ('credit','debit')
    UNION ALL
    SELECT 'usdt:'||id,'usdt_clearance','wallet:'||buyer,cents FROM usdt_topups WHERE tenant=${tenant} AND state='paid'
    UNION ALL
    SELECT 'epay:'||id,'epay_clearance','wallet:'||buyer,cents
    FROM epay_topups WHERE tenant=${tenant} AND state='paid'
    UNION ALL
    SELECT 'reversal:'||r.order_id,'sales','wallet:'||p.buyer,p.price
    FROM order_reversals r JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id
    WHERE r.tenant=${tenant} AND p.state='claimed'
    UNION ALL
    SELECT 'clawback:'||order_id||':'||beneficiary,'receivable:'||beneficiary,'commission',cents
    FROM commission_debts WHERE tenant=${tenant}
    UNION ALL
    SELECT 'offset:'||id,'wallet:'||beneficiary,'receivable:'||beneficiary,cents
    FROM commission_offsets WHERE tenant=${tenant}
    UNION ALL
    SELECT 'restock:'||s.order_id,CASE WHEN s.current_cost>p.cost THEN 'inventory' ELSE 'inventory_adjustment' END,
      CASE WHEN s.current_cost>p.cost THEN 'inventory_adjustment' ELSE 'inventory' END,abs(s.current_cost-p.cost)
      FROM stock_returns s JOIN purchases p ON p.tenant=s.tenant AND p.id=s.order_id WHERE s.tenant=${tenant} AND p.state='refunded'
    UNION ALL
    SELECT 'stock:'||id,
      CASE WHEN delta>0 THEN 'inventory' ELSE 'inventory_adjustment' END,
      CASE WHEN delta>0 THEN 'inventory_adjustment' ELSE 'inventory' END,abs(delta)
    FROM (
      SELECT id,(after_change->>'cost')::numeric*(after_change->>'available')::numeric
        -coalesce((before_change->>'cost')::numeric*(before_change->>'available')::numeric,0) AS delta
      FROM catalog_changes WHERE tenant=${tenant}
    ) stock WHERE delta<>0
  ), actual AS (
    SELECT event,debit,credit,cents FROM ledger_entries WHERE tenant=${tenant}
    AND split_part(event,':',1) IN ('commission','withdraw','reject','paid','voucher','warranty','topup','reversal','clawback','offset','upstream','restock','stock','alipay','epay','usdt','return_hold','return_paid','return_release','adjust')
  )
  SELECT event FROM expected FULL JOIN actual USING(event)
  WHERE (expected.debit,expected.credit,expected.cents)
    IS DISTINCT FROM (actual.debit,actual.credit,actual.cents)
  UNION ALL
  SELECT 'overpaid:'||order_id FROM commission_debts WHERE tenant=${tenant} AND remaining<0
  UNION ALL
  SELECT 'return_unresolved:'||topup FROM stripe_returns WHERE tenant=${tenant}
    AND resolved_at IS NULL AND created_at<now()-interval '24 hours'`);
}

/** 三组检查必须在调用方的同一可重复读事务里执行。只保留有限诊断样本。 */
export async function inspect(tx: PostgresJsDatabase, tenant: string) {
  const wallets = await reconcile(tx, tenant);
  const orders = await checkPurchases(tx, tenant);
  const events = await checkFinance(tx, tenant);
  return {
    count: wallets.length + orders.length + events.length,
    samples: {
      wallets: wallets.slice(0, 10).map((row) => row.account),
      orders: orders.slice(0, 10).map((row) => row.event),
      events: events.slice(0, 10).map((row) => String(row.event)),
    },
  };
}
