-- 双方只登记已在外部发生的划款。用原应付账套和应收账套定位往来，负余额代表退回多结部分。
CREATE TABLE shop_settlements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 debtor uuid NOT NULL REFERENCES tenants(tenant), creditor uuid NOT NULL REFERENCES tenants(tenant),
 sender uuid NOT NULL, recipient uuid NOT NULL, cents bigint NOT NULL CHECK(cents>0),
 reference text NOT NULL CHECK(length(reference) BETWEEN 4 AND 80), submitted_by uuid NOT NULL,
 submitted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 accepted boolean, decided_by uuid, decided_at timestamptz,
 FOREIGN KEY(sender,submitted_by) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(recipient,decided_by) REFERENCES accounts(tenant,buyer),
 CHECK(debtor<>creditor AND ((sender=debtor AND recipient=creditor) OR (sender=creditor AND recipient=debtor))),
 CHECK((accepted IS NULL)=(decided_by IS NULL) AND (accepted IS NULL)=(decided_at IS NULL)),
 UNIQUE(sender,reference)
);
CREATE UNIQUE INDEX settlement_open ON shop_settlements(debtor,creditor) WHERE accepted IS NULL;
ALTER TABLE shop_settlements ENABLE ROW LEVEL SECURITY;
CREATE POLICY settlement_system ON shop_settlements FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)='system') WITH CHECK(current_setting('accthub.tenant',true)='system');
GRANT SELECT,INSERT,UPDATE(accepted,decided_by,decided_at) ON shop_settlements TO accthub_runtime;

CREATE VIEW settlement_ledger WITH (security_barrier=true) AS
 SELECT v.book AS tenant,'collection:transfer:'||s.id AS event,
 CASE WHEN s.sender=v.book THEN v.account ELSE 'bank' END AS debit,
 CASE WHEN s.sender=v.book THEN 'bank' ELSE v.account END AS credit,s.cents
 FROM shop_settlements s CROSS JOIN LATERAL (VALUES
 (s.debtor,'due_to:'||s.creditor),(s.creditor,'due_from:'||s.debtor)) v(book,account)
 WHERE s.accepted AND (current_setting('accthub.tenant',true) IN ('system',v.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='shop_settlements'::regclass),'USAGE'));
GRANT SELECT ON settlement_ledger TO accthub_runtime;
CREATE FUNCTION finalize_shop_settlement() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF OLD.accepted IS NOT NULL OR NEW.accepted IS NULL THEN RAISE EXCEPTION '结算状态无效'; END IF;
 IF NEW.accepted THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
    SELECT tenant,event,debit,credit,cents FROM settlement_ledger WHERE event='collection:transfer:'||NEW.id ORDER BY tenant;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION finalize_shop_settlement() FROM PUBLIC;
CREATE TRIGGER settle_books AFTER UPDATE ON shop_settlements FOR EACH ROW EXECUTE FUNCTION finalize_shop_settlement();

-- 按同一对账方向锁定未交付、未分配及退款中的交易，不将其显示为可结算。
CREATE VIEW shop_dues WITH (security_invoker=true) AS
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
 )) AS blocked
 FROM ledger_balances l JOIN tenants d ON d.tenant::text=l.tenant
 JOIN tenants a ON 'due_to:'||a.tenant=l.account
 JOIN ledger_balances m ON m.tenant=a.tenant::text AND m.account='due_from:'||d.tenant
 LEFT JOIN unsettled u ON u.tenant=d.tenant AND u.branch=a.tenant
 WHERE l.cents<>0;
GRANT SELECT ON shop_dues TO accthub_runtime;
