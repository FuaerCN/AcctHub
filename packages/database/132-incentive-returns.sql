-- 同一订单只允许一笔退款在途。用已成功金额锁定舍入基准，失败重试不占份额。
ALTER TABLE partial_refunds ADD COLUMN prior_paid bigint NOT NULL DEFAULT 0 CHECK(prior_paid>=0);
CREATE FUNCTION record_prior_paid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 SELECT coalesce(sum(cents),0) INTO NEW.prior_paid FROM partial_refunds
 WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state='succeeded';
 RETURN NEW;
END $$;
CREATE TRIGGER partial_prior BEFORE INSERT ON partial_refunds FOR EACH ROW EXECUTE FUNCTION record_prior_paid();

CREATE VIEW incentive_returns WITH(security_invoker=true) AS
 SELECT r.tenant,r.id,r.order_id,r.resolved_at,plan.beneficiary,plan.promo,
 'incentive:'||r.id||':'||plan.beneficiary AS event,
 CASE WHEN plan.promo THEN 'promo:' ELSE 'receivable:' END||plan.beneficiary AS debit,
 CASE WHEN plan.promo THEN 'promo_expense' ELSE 'commission' END AS credit,
 delta.cents
 FROM partial_refunds r JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id
 CROSS JOIN LATERAL (
 SELECT beneficiary,cents,false AS promo FROM commission_plan WHERE tenant=p.tenant AND purchase=p.id
 UNION ALL SELECT inviter,cents,true FROM credit_plans WHERE tenant=p.tenant AND order_id=p.id
 ) plan
 CROSS JOIN LATERAL (SELECT (div(plan.cents::numeric*(r.prior_paid+r.cents),p.price-p.promo_cents)
 -div(plan.cents::numeric*r.prior_paid,p.price-p.promo_cents))::bigint AS cents) delta
 WHERE r.state='succeeded' AND delta.cents>0;
GRANT SELECT ON incentive_returns TO accthub_runtime;

ALTER TABLE commission_offsets DROP CONSTRAINT commission_offsets_tenant_order_id_fkey;
CREATE OR REPLACE VIEW commission_debts WITH(security_invoker=true) AS
 SELECT d.*,d.cents-coalesce((SELECT sum(o.cents) FROM commission_offsets o
 WHERE o.tenant=d.tenant AND o.beneficiary=d.beneficiary AND o.order_id=d.order_id),0) AS remaining
 FROM (
 SELECT r.tenant,r.order_id,c.beneficiary,r.created_at,c.cents
 FROM order_reversals r JOIN commission_plan c ON c.tenant=r.tenant AND c.purchase=r.order_id
 WHERE c.cents>0 AND NOT r.via_parts
 UNION ALL
 SELECT tenant,order_id,beneficiary,min(resolved_at),sum(cents)::bigint FROM incentive_returns
 WHERE NOT promo GROUP BY tenant,order_id,beneficiary
 ) d;
