-- 预计费用用于付款前保本，实际费用仅在渠道明细核对通过后入账。
ALTER TABLE checkout_payments ADD COLUMN estimated_fee bigint NOT NULL DEFAULT 0 CHECK(estimated_fee BETWEEN 0 AND cents);
ALTER TABLE purchases ADD COLUMN estimated_fee bigint NOT NULL DEFAULT 0 CHECK(estimated_fee BETWEEN 0 AND price);
CREATE TABLE processing_fees(
 tenant uuid NOT NULL, channel text NOT NULL, reference text NOT NULL, topup uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('payment','refund')),
 cents bigint NOT NULL CHECK(cents>=0), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,channel,reference)
);
CREATE INDEX fees_by_topup ON processing_fees(tenant,channel,topup);
ALTER TABLE processing_fees ENABLE ROW LEVEL SECURITY;
CREATE POLICY processing_scope ON processing_fees TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON processing_fees TO accthub_runtime;
CREATE FUNCTION post_processing_fees() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
 SELECT tenant,'processing:'||channel||':'||reference,'processing_expense',channel||'_clearance',cents
 FROM inserted WHERE cents>0 ORDER BY reference;
 RETURN NULL;
END $$;
CREATE TRIGGER processing_post AFTER INSERT ON processing_fees
 REFERENCING NEW TABLE AS inserted FOR EACH STATEMENT EXECUTE FUNCTION post_processing_fees();

-- 独立收款的服务费由店主在上级经营钱包支付，按原始凭证过账时刻归属本店。
CREATE VIEW owner_fee_expenses WITH(security_barrier=true) AS
 SELECT f.branch AS tenant,l.posted_at,CASE WHEN l.credit='fee_income' THEN l.cents ELSE -l.cents END AS expense
 FROM shop_fees f JOIN ledger_entries l ON l.tenant=f.tenant::text
 AND (l.event IN ('fee_earned:'||f.id,'fee_reversed:'||f.id)
 OR EXISTS(SELECT FROM partial_fee_returns r WHERE r.fee=f.id AND l.event='partial_fee:'||r.refund))
 WHERE NOT f.withheld AND (current_setting('accthub.tenant',true) IN ('system',f.branch::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='shop_fees'::regclass),'USAGE'));
GRANT SELECT ON owner_fee_expenses TO accthub_runtime;
CREATE VIEW payment_margins WITH(security_barrier=true) AS
 SELECT c.tenant,c.buyer,c.request_id,c.price-c.promo_cents-c.cost-coalesce(f.cents,0) AS margin
 FROM checkouts c LEFT JOIN shop_fees f ON f.branch=c.tenant AND f.buyer=c.buyer AND f.request_id=c.request_id
 WHERE current_setting('accthub.tenant',true) IN ('system',c.tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='checkouts'::regclass),'USAGE');
GRANT SELECT ON payment_margins TO accthub_runtime;
-- 只公开本店订单承担的费用及已退采购成本，不泄露上级规则或其他店铺。
CREATE OR REPLACE VIEW order_charges WITH (security_barrier=true) AS
 SELECT p.tenant,p.id,coalesce(f.cents,0) AS fee,
 p.price-p.promo_cents-p.cost-coalesce(f.cents,0) -p.estimated_fee AS margin,
 CASE WHEN f.state='earned' THEN f.cents-coalesce((SELECT sum(r.cents) FROM partial_fee_returns r WHERE r.fee=f.id),0) ELSE 0 END AS net_fee,
 'partnership:rebate:'||s.id AS rebate
 FROM purchases p
 LEFT JOIN shop_fees f ON f.branch=p.tenant AND f.buyer=p.buyer AND f.request_id=p.request_id
 LEFT JOIN supply_steps s ON s.tenant=p.tenant AND s.retailer=p.tenant AND s.buyer=p.buyer AND s.request_id=p.request_id AND s.returned
 WHERE current_setting('accthub.tenant',true) IN ('system',p.tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='shop_fees'::regclass),'USAGE');
GRANT SELECT ON order_charges TO accthub_runtime;
