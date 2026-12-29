-- 每层独立申请。审批指向明确轮次，已处理记录不可重写。
DROP TRIGGER post_supply_return ON supply_steps;
DROP FUNCTION post_supply_return();
CREATE TABLE supply_refunds(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 step uuid NOT NULL REFERENCES supply_steps(id),
 revision int NOT NULL CHECK(revision>0),
 cents bigint NOT NULL CHECK(cents>0),
 requested_by uuid NOT NULL,requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 decided_by uuid,decided_at timestamptz,approved boolean,
 UNIQUE(step,revision),
 CHECK((approved IS NULL)=(decided_by IS NULL) AND (approved IS NULL)=(decided_at IS NULL))
);
-- 原凭证事件号由供货步骤标识生成，迁入首轮时保持原凭证引用，避免重复入账。
INSERT INTO supply_refunds(id,step,revision,cents,requested_by,requested_at,decided_by,decided_at,approved)
 SELECT id,id,1,cents,requested_by,requested_at,decided_by,decided_at,returned FROM supply_steps WHERE requested_at IS NOT NULL;
CREATE UNIQUE INDEX one_pending_supply_refund ON supply_refunds(step) WHERE approved IS NULL;
ALTER TABLE supply_refunds ENABLE ROW LEVEL SECURITY;
CREATE POLICY refund_system ON supply_refunds TO accthub_runtime USING(current_setting('accthub.tenant',true)='system');
GRANT SELECT,INSERT,UPDATE(decided_by,decided_at,approved) ON supply_refunds TO accthub_runtime;
CREATE OR REPLACE VIEW partnership_ledger WITH (security_barrier=true) AS
 SELECT * FROM partnership_sales
 UNION ALL
 SELECT x.book,'partnership:'||x.kind||':'||r.id,x.debit,x.credit,r.cents
 FROM supply_steps s JOIN supply_refunds r ON r.step=s.id CROSS JOIN LATERAL (VALUES
  (s.payer,'return',CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,CASE WHEN s.withheld THEN 'due_to:'||s.retailer ELSE 'wallet:'||s.owner_id END,true),
  (s.supplier,'cancel_sale','sales','due_from:'||s.payer,s.supplier<>s.payer),
  (s.retailer,'rebate',CASE WHEN s.withheld THEN 'due_from:'||s.payer ELSE 'owner_funding' END,'cost_of_sales',true)
 ) x(book,kind,debit,credit,required)
 WHERE r.approved AND x.required AND (current_setting('accthub.tenant',true) IN ('system',x.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE'));
-- 由事实确定下一步处理店铺。只向直接参与方展示协议内的金额和店铺名。
CREATE OR REPLACE VIEW trade_tasks WITH(security_barrier=true) AS
 SELECT v.tenant,x.kind,x.ref,x.opened,x.cents,x.reason,t.slug AS responsible,
 v.tenant=x.owner AS actionable,other.slug AS counterpart,
 CASE WHEN v.tenant=x.local_shop THEN x.local_order END AS purchase
 FROM (
 SELECT 'supply' AS kind,'return:'||s.id AS ref,r.requested_at AS opened,r.cents,
 'procurement' AS reason,s.supplier AS owner,s.retailer AS peer,s.tenant AS local_shop,p.id AS local_order
 FROM supply_steps s JOIN supply_refunds r ON r.step=s.id LEFT JOIN purchases p ON (p.tenant,p.buyer,p.request_id)=(s.tenant,s.buyer,s.request_id)
 WHERE r.approved IS NULL
 UNION ALL
 SELECT 'finance','transfer:'||id,submitted_at,cents,'settlement',recipient,sender,NULL,NULL
 FROM shop_settlements WHERE accepted IS NULL
 UNION ALL
 SELECT 'supply','terms:'||a.id,a.decided_at,a.cents,'terms',a.supplier,a.retailer,NULL,NULL
 FROM supply_agreements a JOIN offers o ON (o.tenant,o.sku)=(a.supplier,a.source)
 WHERE a.state='active' AND a.expires>now() AND (o.cost>a.cents OR o.variant<>a.variant OR o.warranty_days<a.warranty OR o.archived_at IS NOT NULL)
 ) x CROSS JOIN LATERAL (VALUES(x.owner,x.peer),(x.peer,x.owner)) v(tenant,partner)
 JOIN tenants t ON t.tenant=x.owner JOIN tenants other ON other.tenant=v.partner
 WHERE current_setting('accthub.tenant',true) IN ('system',v.tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE');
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
 SELECT FROM supply_steps s WHERE s.payer=d.tenant AND s.supplier=a.tenant AND EXISTS(SELECT FROM supply_refunds r WHERE r.step=s.id AND r.approved IS NULL)
 ) OR EXISTS(
 SELECT FROM supply_steps s JOIN supply_agreements g ON s.agreement=g.id
 WHERE s.payer=d.tenant AND s.supplier=a.tenant AND s.state='earned' AND s.cents>(SELECT coalesce(sum(r.cents),0) FROM supply_refunds r WHERE r.step=s.id AND r.approved)
 AND s.earned_at+g.settlement_days*interval '24 hours'>clock_timestamp()
 )) AS blocked
 FROM ledger_balances l JOIN tenants d ON d.tenant::text=l.tenant
 JOIN tenants a ON 'due_to:'||a.tenant=l.account
 JOIN ledger_balances m ON m.tenant=a.tenant::text AND m.account='due_from:'||d.tenant
 LEFT JOIN unsettled u ON u.tenant=d.tenant AND u.branch=a.tenant
 WHERE l.cents<>0;
GRANT SELECT ON shop_dues TO accthub_runtime;

DROP VIEW order_charges;
CREATE VIEW order_charges WITH (security_barrier=true) AS
 SELECT p.tenant,p.id,coalesce(f.cents,0) AS fee,
 p.price-p.promo_cents-p.cost-coalesce(f.cents,0) -p.estimated_fee AS margin,
 CASE WHEN f.state='earned' THEN f.cents-coalesce((SELECT sum(r.cents) FROM partial_fee_returns r WHERE r.fee=f.id),0) ELSE 0 END AS net_fee
 FROM purchases p
 LEFT JOIN shop_fees f ON f.branch=p.tenant AND f.buyer=p.buyer AND f.request_id=p.request_id
 WHERE current_setting('accthub.tenant',true) IN ('system',p.tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='shop_fees'::regclass),'USAGE');
GRANT SELECT ON order_charges TO accthub_runtime;

CREATE VIEW order_rebates WITH(security_barrier=true) AS
 SELECT p.tenant,p.id,'partnership:rebate:'||r.id AS rebate
 FROM purchases p JOIN supply_steps s ON (s.tenant,s.buyer,s.request_id,s.retailer)=(p.tenant,p.buyer,p.request_id,p.tenant)
 JOIN supply_refunds r ON r.step=s.id AND r.approved
 WHERE current_setting('accthub.tenant',true) IN ('system',p.tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE');
GRANT SELECT ON order_rebates TO accthub_runtime;
ALTER TABLE supply_steps DROP COLUMN requested_at,DROP COLUMN requested_by,DROP COLUMN decided_at,DROP COLUMN decided_by,DROP COLUMN returned;

CREATE FUNCTION record_supply_refund() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE s supply_steps%ROWTYPE;
BEGIN
 SELECT * INTO STRICT s FROM supply_steps WHERE id=NEW.step AND state='earned' FOR UPDATE;
 IF TG_OP='INSERT' THEN
  IF NEW.approved IS NOT NULL OR NEW.revision<>(SELECT count(*)+1 FROM supply_refunds WHERE step=s.id)
   OR NEW.cents>s.cents-(SELECT coalesce(sum(cents),0) FROM supply_refunds WHERE step=s.id AND approved)
   OR NOT EXISTS(SELECT FROM accounts WHERE tenant=s.retailer AND buyer=NEW.requested_by)
   OR NOT EXISTS(SELECT FROM supply_agreements WHERE id=s.agreement AND s.earned_at+refund_days*interval '24 hours'>clock_timestamp())
   THEN RAISE EXCEPTION '不符合采购退款条件' USING ERRCODE='23514'; END IF;
 ELSIF OLD.approved IS NOT NULL OR NEW.approved IS NULL OR NOT EXISTS(SELECT FROM accounts WHERE tenant=s.supplier AND buyer=NEW.decided_by)
   THEN RAISE EXCEPTION '审批无效' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER check_supply_refund BEFORE INSERT OR UPDATE ON supply_refunds FOR EACH ROW EXECUTE FUNCTION record_supply_refund();
CREATE FUNCTION post_supply_refund() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
 SELECT * FROM partnership_ledger WHERE event IN
 ('partnership:return:'||NEW.id,'partnership:cancel_sale:'||NEW.id,'partnership:rebate:'||NEW.id)
 ORDER BY tenant,event;
 RETURN NEW;
END $$;
CREATE TRIGGER post_supply_refund AFTER UPDATE ON supply_refunds FOR EACH ROW WHEN(NEW.approved) EXECUTE FUNCTION post_supply_refund();
REVOKE ALL ON FUNCTION post_supply_refund(),record_supply_refund() FROM PUBLIC;
