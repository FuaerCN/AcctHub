-- 协议时钟以每一层实际履约为起点，采购退款与消费者售后相互独立。
ALTER TABLE supply_agreements
 ADD COLUMN response_hours int NOT NULL DEFAULT 24 CHECK(response_hours BETWEEN 1 AND 720),
 ADD COLUMN refund_days int NOT NULL DEFAULT 30 CHECK(refund_days BETWEEN 1 AND 3650),
 ADD COLUMN settlement_days int NOT NULL DEFAULT 0 CHECK(settlement_days BETWEEN 0 AND 365),
 ADD COLUMN extra_days int NOT NULL DEFAULT 0 CHECK(extra_days>=0 AND warranty+extra_days<=3650);
GRANT UPDATE(extra_days) ON supply_agreements TO accthub_runtime;
ALTER TABLE supply_steps ADD COLUMN earned_at timestamptz;
CREATE FUNCTION mark_earned() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.state='earned' AND OLD.state='held' THEN NEW.earned_at:=clock_timestamp(); END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER supply_clock BEFORE UPDATE OF state ON supply_steps FOR EACH ROW EXECUTE FUNCTION mark_earned();
CREATE INDEX supply_clock_by_pair ON supply_steps(payer,supplier,earned_at) WHERE state='earned';
CREATE OR REPLACE VIEW shop_dues WITH (security_invoker=true) AS
 WITH unsettled AS (
 SELECT DISTINCT c.tenant,c.branch FROM collection_events c
 JOIN checkout_payments x ON x.request_id=c.payment
 JOIN checkouts h ON (h.tenant,h.buyer,h.request_id)=(x.tenant,x.buyer,x.checkout_id)
 LEFT JOIN purchases p ON p.tenant=h.tenant AND p.id=h.order_id
 WHERE c.kind='paid' AND (
 p.state='reserved'
 OR (x.state='unallocated' AND NOT EXISTS(SELECT FROM collection_events r WHERE r.payment=c.payment AND r.kind='returned'))
 OR EXISTS(SELECT FROM checkout_refunds r WHERE r.payment=c.payment AND r.destination IS NULL)
 OR EXISTS(SELECT FROM partial_refunds r WHERE r.payment=c.payment AND r.state='pending'))
 )
 SELECT d.tenant AS debtor,a.tenant AS creditor,d.slug AS debtor_name,a.slug AS creditor_name,
 l.cents, (l.cents<>-m.cents OR u.tenant IS NOT NULL OR EXISTS(
 SELECT FROM supply_steps s WHERE s.payer=d.tenant AND s.supplier=a.tenant AND s.requested_at IS NOT NULL AND s.returned IS NULL
 ) OR EXISTS(
 SELECT FROM supply_steps s JOIN supply_agreements g ON s.agreement=g.id
 WHERE s.payer=d.tenant AND s.supplier=a.tenant AND s.state='earned' AND s.returned IS DISTINCT FROM TRUE
 AND s.earned_at+g.settlement_days*interval '24 hours'>clock_timestamp()
 )) AS blocked
 FROM ledger_balances l JOIN tenants d ON d.tenant::text=l.tenant
 JOIN tenants a ON 'due_to:'||a.tenant=l.account
 JOIN ledger_balances m ON m.tenant=a.tenant::text AND m.account='due_from:'||d.tenant
 LEFT JOIN unsettled u ON u.tenant=d.tenant AND u.branch=a.tenant
 WHERE l.cents<>0;
GRANT SELECT ON shop_dues TO accthub_runtime;
