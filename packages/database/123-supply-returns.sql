-- 每一层采购独立协商。只冲销该层采购价，已交付的授权不回库存，不变更消费者退款状态。
ALTER TABLE supply_steps
 ADD COLUMN requested_by uuid,
 ADD COLUMN requested_at timestamptz,
 ADD COLUMN decided_by uuid,
 ADD COLUMN decided_at timestamptz,
 ADD COLUMN returned boolean,
 ADD FOREIGN KEY(retailer,requested_by) REFERENCES accounts(tenant,buyer),
 ADD FOREIGN KEY(supplier,decided_by) REFERENCES accounts(tenant,buyer),
 ADD CHECK((requested_by IS NULL)=(requested_at IS NULL) AND
           (decided_by IS NULL)=(decided_at IS NULL) AND (returned IS NULL)=(decided_by IS NULL) AND
           (decided_by IS NULL OR requested_by IS NOT NULL) AND (requested_by IS NULL OR state='earned'));
CREATE POLICY supply_return_system ON supply_steps FOR UPDATE TO accthub_runtime
 USING(current_setting('accthub.tenant',true)='system') WITH CHECK(current_setting('accthub.tenant',true)='system');
GRANT UPDATE(requested_by,requested_at,decided_by,decided_at,returned) ON supply_steps TO accthub_runtime;
CREATE INDEX supply_by_retailer ON supply_steps(retailer,id) WHERE state='earned';
CREATE INDEX supply_by_supplier ON supply_steps(supplier,id) WHERE state='earned';

ALTER VIEW partnership_ledger RENAME TO partnership_sales;
CREATE VIEW partnership_ledger WITH (security_barrier=true) AS
 SELECT * FROM partnership_sales
 UNION ALL
 SELECT x.book,'partnership:'||x.kind||':'||s.id,x.debit,x.credit,s.cents
 FROM supply_steps s CROSS JOIN LATERAL (VALUES
  (s.payer,'return',CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,'wallet:'||s.owner_id,true),
  (s.supplier,'cancel_sale','sales','due_from:'||s.payer,s.supplier<>s.payer),
  (s.retailer,'rebate','owner_funding','cost_of_sales',true)
 ) x(book,kind,debit,credit,required)
 WHERE s.returned AND x.required AND (current_setting('accthub.tenant',true) IN ('system',x.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE'));
GRANT SELECT ON partnership_ledger TO accthub_runtime;
REVOKE SELECT ON partnership_sales FROM accthub_runtime;

CREATE FUNCTION post_supply_return() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF OLD.decided_by IS NOT NULL OR (OLD.requested_by IS NOT NULL AND
   (NEW.requested_by IS DISTINCT FROM OLD.requested_by OR NEW.requested_at IS DISTINCT FROM OLD.requested_at))
   OR (NEW.decided_by IS NOT NULL AND OLD.requested_by IS NULL) THEN
   RAISE EXCEPTION '采购退款状态已变更' USING ERRCODE='23514';
 END IF;
 IF NEW.returned THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   SELECT tenant,event,debit,credit,cents FROM partnership_ledger WHERE event IN
    ('partnership:return:'||NEW.id,'partnership:cancel_sale:'||NEW.id,'partnership:rebate:'||NEW.id)
   ORDER BY tenant,event;
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION post_supply_return() FROM PUBLIC;
CREATE TRIGGER post_supply_return AFTER UPDATE OF requested_by,requested_at,decided_by,decided_at,returned
 ON supply_steps FOR EACH ROW EXECUTE FUNCTION post_supply_return();
