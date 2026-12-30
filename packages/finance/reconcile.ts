import { sql } from 'drizzle-orm';
import type { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { reconcile } from '../ledger/index.ts';

// 从订单独立推导应有凭证，覆盖缺失、多记、错户、借贷方向与金额。
export async function checkPurchases(db: PostgresJsDatabase, tenant: string) {
  return db.execute<{ event: string; expected: string | null; actual: string | null }>(sql`
 WITH expected AS (
 SELECT x.kind || ':' || p.id::text AS event,x.debit,x.credit,x.cents
 FROM purchases p CROSS JOIN LATERAL (VALUES
 ('reserve',case when p.from_collection then 'collection_pending:'||p.id else 'wallet:' || p.buyer::text end,'unearned',p.price-p.promo_cents,true),
 ('promo_spend','promo:'||p.buyer::text,'unearned',p.promo_cents,p.promo_cents>0),
 ('sale','unearned','sales',p.price,p.state='claimed'),
 ('cost','cost_of_sales','inventory',p.cost,p.state='claimed' AND p.cost>0),
 ('refund','unearned',case when p.from_collection then 'collection_pending:'||p.id else 'wallet:' || p.buyer::text end,p.price-p.promo_cents,p.state='refunded'),
 ('promo_refund','unearned','promo:'||p.buyer::text,p.promo_cents,p.state='refunded' AND p.promo_cents>0)
 ) AS x(kind,debit,credit,cents,required)
 WHERE p.tenant=${tenant} AND x.required
 ), actual AS (
 SELECT event,debit,credit,cents FROM ledger_entries
 WHERE tenant=${tenant} AND split_part(event,':',1) IN ('reserve','sale','cost','refund','promo_spend','promo_refund')
 )
 SELECT event,expected.cents::text AS expected,actual.cents::text AS actual
 FROM expected FULL JOIN actual USING (event)
 WHERE (expected.debit,expected.credit,expected.cents)
 IS DISTINCT FROM (actual.debit,actual.credit,actual.cents)
 ORDER BY event`);
}

// 完全依据订单快照独立复算最大余数分配，含平台留存及同余时的稳定排序。
// 使用 numeric 乘法和整数商，避免大额乘基点溢出或在除法时提前四舍五入。
const allocationCheck = (tenant: string) => sql`
  WITH snapshot AS (
    SELECT c.purchase,c.beneficiary,p.buyer,c.depth,c.bps,c.cents,
      (select margin from order_charges where tenant=p.tenant and id=p.id)::numeric AS margin
    FROM commission_plan c JOIN purchases p ON c.tenant=p.tenant AND c.purchase=p.id
    WHERE c.tenant=${tenant}
  ), shares AS (
    SELECT purchase,beneficiary::text AS recipient,margin,cents,margin*bps AS numerator FROM snapshot
    UNION ALL
    SELECT purchase,'platform',margin,NULL::bigint,margin*greatest(10000-sum(bps),0)
      FROM snapshot GROUP BY purchase,margin
  ), ranked AS (
    SELECT purchase,recipient,cents,div(numerator,10000) AS base,
      margin-sum(div(numerator,10000)) OVER (PARTITION BY purchase) AS extra,
      row_number() OVER (PARTITION BY purchase ORDER BY mod(numerator,10000) DESC,recipient COLLATE "C") AS priority
    FROM shares
  )
  SELECT purchase FROM ranked WHERE recipient<>'platform'
    AND cents<>base+CASE WHEN priority<=extra THEN 1 ELSE 0 END
  UNION
  SELECT purchase FROM snapshot GROUP BY purchase
    HAVING sum(bps)>10000 OR max(depth)<>count(*) OR bool_or(beneficiary=buyer)
`;

export async function checkFinance(db: PostgresJsDatabase, tenant: string) {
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
    SELECT x.kind||':'||r.payment,x.debit,x.credit,r.cents FROM checkout_refunds r
    CROSS JOIN LATERAL (VALUES
     ('route_hold','wallet:'||r.buyer,'return_due:'||r.buyer,true),
     ('route_release','return_due:'||r.buyer,'wallet:'||r.buyer,r.destination IS NOT NULL)
    ) x(kind,debit,credit,required) WHERE r.tenant=${tenant} AND x.required
    UNION ALL
    SELECT 'service_credit:'||r.order_id,'service_cost','wallet:'||p.buyer,r.cents FROM support_credits r
    JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id WHERE r.tenant=${tenant}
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
    SELECT r.provider||'_'||x.kind||':'||r.topup,x.debit,x.credit,r.cents
    FROM (
      SELECT provider,topup,buyer,cents,state='succeeded' AS paid,state='failed' AS failed FROM channel_returns WHERE tenant=${tenant}
      UNION ALL SELECT 'usdt',topup,buyer,cents,state='paid',state='failed' FROM usdt_returns WHERE tenant=${tenant}
    ) r CROSS JOIN LATERAL (VALUES
      ('hold','wallet:'||r.buyer,r.provider||'_refund_pending',true),
      ('paid',r.provider||'_refund_pending',r.provider||'_clearance',r.paid),
      ('release',r.provider||'_refund_pending','wallet:'||r.buyer,r.failed)
    ) x(kind,debit,credit,required) WHERE x.required
    UNION ALL
    SELECT 'tier_fee:'||u.request_id,'wallet:'||u.buyer,'tier_income',c.cents
    FROM tier_upgrades u JOIN tier_configs c USING(tenant,level,version) WHERE u.tenant=${tenant}
    UNION ALL
    SELECT 'tier_reward:'||u.request_id,'commission','wallet:'||u.parent,c.cents*c.bps/10000
    FROM tier_upgrades u JOIN tier_configs c USING(tenant,level,version)
    WHERE u.tenant=${tenant} AND u.parent IS NOT NULL AND c.cents*c.bps>=10000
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
    SELECT 'promo_reverse:'||r.order_id,'sales','promo:'||p.buyer,p.promo_cents
    FROM order_reversals r JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id
    WHERE r.tenant=${tenant} AND p.state='claimed' AND p.promo_cents>0
    UNION ALL
    SELECT x.kind||':'||p.id,x.debit,x.credit,least(nullif(c.maximum_cents,0),floor((select margin from order_charges where tenant=p.tenant and id=p.id)::numeric*c.bps/10000))::bigint
    FROM credit_plans a JOIN credit_rates c USING(tenant,version)
    JOIN purchases p ON a.tenant=p.tenant AND a.order_id=p.id
    LEFT JOIN order_reversals r ON r.tenant=p.tenant AND r.order_id=p.id
    CROSS JOIN LATERAL (VALUES ('promo_reward','promo_expense','promo:'||a.inviter,true),
      ('promo_revoke','promo:'||a.inviter,'promo_expense',r.order_id IS NOT NULL AND NOT r.via_parts)) x(kind,debit,credit,required)
    WHERE a.tenant=${tenant} AND p.state='claimed' AND x.required
    UNION ALL
    SELECT 'reversal:'||r.order_id,'sales',case when p.from_collection then 'collection_pending:'||p.id else 'wallet:'||p.buyer end,p.price-p.promo_cents
    FROM order_reversals r JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id
    WHERE r.tenant=${tenant} AND p.state='claimed' AND NOT r.via_parts
    UNION ALL
    SELECT 'clawback:'||order_id||':'||beneficiary,'receivable:'||beneficiary,'commission',cents
    FROM commission_debts d WHERE tenant=${tenant} AND EXISTS(SELECT FROM order_reversals r WHERE r.tenant=d.tenant AND r.order_id=d.order_id AND NOT r.via_parts)
    UNION ALL SELECT event,debit,credit,cents FROM incentive_returns WHERE tenant=${tenant}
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
    UNION ALL
    SELECT v.kind||':'||f.id,v.debit,v.credit,f.cents
    FROM shop_fees f CROSS JOIN LATERAL (VALUES
     ('fee_hold','wallet:'||agent,'fee_pending:'||agent,true),
     ('fee_earned','fee_pending:'||agent,'fee_income',state IN ('earned','reversed')),
     ('fee_released','fee_pending:'||agent,'wallet:'||agent,state='released'),
     ('fee_reversed','fee_income','wallet:'||agent,state='reversed')
    ) v(kind,debit,credit,applied) WHERE f.tenant=${tenant} AND NOT f.withheld AND v.applied AND f.cents>0
    UNION ALL
    SELECT event,debit,credit,cents FROM prepurchase_ledger WHERE tenant=${tenant}
    UNION ALL SELECT event,debit,credit,cents FROM settlement_ledger WHERE tenant=${tenant}
    UNION ALL SELECT event,debit,credit,cents FROM resale_offsets WHERE tenant=${tenant}
    UNION ALL SELECT event,debit,credit,cents FROM withheld_fees WHERE tenant=${tenant}
    UNION ALL SELECT event,debit,credit,cents FROM collection_ledger WHERE tenant=${tenant}
    UNION ALL SELECT event,debit,credit,cents FROM partnership_ledger WHERE tenant=${tenant}
    UNION ALL SELECT event,debit,credit,cents FROM portable_ledger WHERE tenant=${tenant}
    UNION ALL SELECT 'processing:'||channel||':'||reference,'processing_expense',channel||'_clearance',cents FROM processing_fees WHERE tenant=${tenant} AND cents>0
    UNION ALL SELECT action||':'||account||':'||h.request_id,
     case when action='checkout_hold' then account else 'held_'||account end,
     case when action='checkout_hold' then 'held_'||account else account end,x.amount
    FROM checkouts h CROSS JOIN LATERAL (VALUES
     ('promo:'||h.buyer,h.promo_cents),
     ('wallet:'||h.buyer,h.price-h.promo_cents-(select min(cents) from checkout_payments cp where (cp.tenant,cp.buyer,cp.checkout_id)=(h.tenant,h.buyer,h.request_id)))
    ) x(account,amount) CROSS JOIN (VALUES ('checkout_hold'),('checkout_release')) y(action)
    WHERE h.tenant=${tenant} and h.cart_head is null and x.amount>0 and (action='checkout_hold' or h.state<>'pending')
    UNION ALL SELECT event,debit,credit,cents FROM partial_ledger WHERE tenant=${tenant}
  ), actual AS (
    SELECT event,debit,credit,cents FROM ledger_entries WHERE tenant=${tenant}
    AND split_part(event,':',1) NOT IN ('reserve','sale','cost','refund','promo_spend','promo_refund')
    AND (split_part(event,':',1) IN ('checkout_hold','checkout_release','processing','route_hold','route_release','service_credit','commission','withdraw','reject','paid','voucher','warranty','topup','reversal','clawback','offset','upstream','restock','stock','alipay','epay','usdt','return_hold','return_paid','return_release','adjust','tier_fee','tier_reward','promo_reward','promo_revoke','promo_reverse','alipay_hold','alipay_paid','alipay_release','epay_hold','epay_paid','epay_release','usdt_hold','usdt_paid','usdt_release')
    OR split_part(event,':',1) IN ('fee_hold','fee_earned','fee_released','fee_reversed','procure','wholesale','wholesale_cost')
    OR split_part(event,':',1) in ('partnership','collection')
    OR split_part(event,':',1) IN ('partial_hold','partial_release','partial_wallet','partial_channel','partial_paid','partial_fee')
    OR ARRAY[debit,credit] && ARRAY['unearned','sales','cost_of_sales','commission','payout_pending',
      'tier_income','voucher_expense','promo_expense','warranty_cost','service_cost','wallet_adjustments','upstream_wallet',
      'stripe_clearance','epay_clearance','alipay_clearance','usdt_clearance','stripe_refund_pending',
      'epay_refund_pending','alipay_refund_pending','usdt_refund_pending']
    OR split_part(debit,':',1) IN ('receivable','promo','return_due') OR split_part(credit,':',1) IN ('receivable','promo','return_due'))
  )
  SELECT event FROM expected FULL JOIN actual USING(event)
  WHERE (expected.debit,expected.credit,expected.cents)
    IS DISTINCT FROM (actual.debit,actual.credit,actual.cents)
  UNION ALL
  SELECT 'route_invalid:'||cp.request_id FROM checkout_payments cp
  JOIN checkouts c ON c.tenant=cp.tenant AND c.buyer=cp.buyer AND c.request_id=cp.checkout_id
  LEFT JOIN purchases p ON p.tenant=c.tenant AND p.id=c.order_id
  LEFT JOIN order_reversals rev ON rev.tenant=c.tenant AND rev.order_id=c.order_id AND NOT rev.via_parts
  LEFT JOIN checkout_refunds r ON r.tenant=cp.tenant AND r.payment=cp.request_id
  WHERE cp.tenant=${tenant} AND (
    (cp.state='unallocated' OR (cp.state='applied' AND (p.state='refunded' OR rev.order_id IS NOT NULL))) IS DISTINCT FROM (r.payment IS NOT NULL)
    OR (r.payment IS NOT NULL AND (cp.buyer,cp.cents,cp.provider,cp.receipt_id)
      IS DISTINCT FROM (r.buyer,r.cents,r.provider,r.receipt_id)))
  UNION ALL
  SELECT 'commission_invalid:'||purchase FROM (${allocationCheck(tenant)}) invalid
  UNION ALL
  SELECT 'partial_invalid:'||p.id FROM purchases p JOIN (
    SELECT tenant,order_id,sum(cents) AS committed,sum(channel) AS routed,
      coalesce(sum(cents) FILTER(WHERE state='succeeded'),0) AS returned
    FROM partial_refunds WHERE tenant=${tenant} AND state<>'failed' GROUP BY tenant,order_id
  ) a ON a.tenant=p.tenant AND a.order_id=p.id
  LEFT JOIN payment_parts x ON x.tenant=p.tenant AND x.buyer=p.buyer AND x.checkout_id=p.request_id AND x.state='applied'
  LEFT JOIN order_reversals v ON v.tenant=p.tenant AND v.order_id=p.id
  WHERE p.tenant=${tenant} AND (p.state<>'claimed' OR a.committed>p.price-p.promo_cents
    OR a.routed<>div(a.committed*coalesce(x.cents,0),p.price-p.promo_cents)
    OR (a.returned=p.price-p.promo_cents) IS DISTINCT FROM coalesce(v.via_parts,false)
    OR v.via_parts=false OR EXISTS(SELECT FROM support_credits c WHERE c.tenant=p.tenant AND c.order_id=p.id)
    OR EXISTS(SELECT FROM partial_refunds r WHERE r.tenant=p.tenant AND r.order_id=p.id AND r.payment IS DISTINCT FROM x.request_id))
  UNION ALL
  SELECT 'invalid_reversal:'||r.order_id FROM order_reversals r JOIN purchases p
    ON p.tenant=r.tenant AND p.id=r.order_id WHERE r.tenant=${tenant} AND (p.state<>'claimed' OR p.buyer=r.actor)
  UNION ALL
  SELECT 'promo_invalid:'||a.order_id FROM credit_plans a JOIN credit_rates c USING(tenant,version)
    JOIN purchases p ON a.tenant=p.tenant AND a.order_id=p.id
    WHERE a.tenant=${tenant} AND (NOT c.enabled OR p.price<c.minimum_cents OR a.cents<>least(nullif(c.maximum_cents,0),floor((select margin from order_charges where tenant=p.tenant and id=p.id)::numeric*c.bps/10000)) OR p.promo_cents<>0
    OR EXISTS(SELECT 1 FROM commission_plan cp WHERE cp.tenant=p.tenant AND cp.purchase=p.id)
    OR NOT EXISTS(SELECT 1 FROM referrals f WHERE f.tenant=p.tenant AND f.buyer=p.buyer AND f.inviter=a.inviter AND f.bps=0))
  UNION ALL
  SELECT 'overpaid:'||order_id FROM commission_debts WHERE tenant=${tenant} AND remaining<0
  UNION ALL
  SELECT 'payout_invalid:'||p.id FROM payout_requests p JOIN withdrawals w USING(tenant,id)
  WHERE p.tenant=${tenant} AND (w.state<>CASE p.state WHEN 'paid' THEN 'paid' WHEN 'cancelled' THEN 'rejected'
    WHEN 'failed' THEN 'rejected' ELSE 'approved' END OR p.reference IS DISTINCT FROM w.reference
    OR (p.state='paid' AND p.actor IS DISTINCT FROM w.payer)
    OR (p.state='unknown' AND p.submitted_at<now()-interval '24 hours'))
  UNION ALL
  SELECT 'return_unresolved:'||topup FROM (
    SELECT topup,created_at,resolved_at FROM stripe_returns WHERE tenant=${tenant}
    UNION ALL SELECT topup,created_at,resolved_at FROM channel_returns WHERE tenant=${tenant}
    UNION ALL SELECT topup,created_at,resolved_at FROM usdt_returns WHERE tenant=${tenant}
    UNION ALL SELECT id,created_at,resolved_at FROM partial_refunds WHERE tenant=${tenant}
    ) unresolved WHERE resolved_at IS NULL AND created_at<now()-interval '24 hours'`);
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
