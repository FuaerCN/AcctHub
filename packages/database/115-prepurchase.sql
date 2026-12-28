-- 供应商必须显式开放每个卡密规格，关闭授权仅影响后续新采购。
CREATE TABLE prepurchase_policies (
 tenant uuid NOT NULL, sku uuid NOT NULL, actor uuid NOT NULL, enabled boolean NOT NULL,
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,sku),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE TABLE prepurchase_receipts (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant uuid NOT NULL, agent uuid NOT NULL, request_id uuid NOT NULL,
 source uuid NOT NULL, branch uuid NOT NULL REFERENCES branches(branch), sku uuid NOT NULL,
 quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 500),
 unit_cost bigint NOT NULL CHECK(unit_cost>0), source_cost bigint NOT NULL CHECK(source_cost BETWEEN 0 AND unit_cost),
 acquired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK(tenant<>branch),
 UNIQUE(tenant,agent,request_id),
 FOREIGN KEY(tenant,agent,branch) REFERENCES branches(parent,agent,branch),
 FOREIGN KEY(tenant,agent) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,source) REFERENCES prepurchase_policies(tenant,sku),
 FOREIGN KEY(branch,sku,id) REFERENCES inventory_batches(tenant,sku,id)
);
CREATE TRIGGER prepurchase_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON prepurchase_receipts
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
ALTER TABLE prepurchase_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE prepurchase_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY policy_scope ON prepurchase_policies FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY receipts_read ON prepurchase_receipts FOR SELECT TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text,branch::text));
CREATE POLICY receipts_write ON prepurchase_receipts FOR INSERT TO accthub_runtime
 WITH CHECK(current_setting('accthub.tenant',true)='system');
GRANT SELECT,INSERT,UPDATE(actor,enabled,changed_at) ON prepurchase_policies TO accthub_runtime;
GRANT SELECT,INSERT ON prepurchase_receipts TO accthub_runtime;

-- 供应商确认批发收入及出库成本，分店按实付入库。货款从父店代理账户一次性扣减。
CREATE VIEW prepurchase_ledger WITH (security_invoker=true) AS
 SELECT tenant,'wholesale:'||id AS event,'wallet:'||agent AS debit,'sales' AS credit,quantity*unit_cost AS cents
 FROM prepurchase_receipts
 UNION ALL SELECT tenant,'wholesale_cost:'||id,'cost_of_sales','inventory',quantity*source_cost
 FROM prepurchase_receipts WHERE source_cost>0
 UNION ALL SELECT branch,'procure:'||id,'inventory','owner_funding',quantity*unit_cost FROM prepurchase_receipts;
GRANT SELECT ON prepurchase_ledger TO accthub_runtime;
