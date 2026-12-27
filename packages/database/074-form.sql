-- 表单定义只追加，订单经店铺、买家和请求号读取成交时使用的定义。
CREATE TABLE purchase_forms(
 tenant uuid NOT NULL,sku uuid NOT NULL,revision integer NOT NULL CHECK(revision>0),
 actor uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 days integer NOT NULL CHECK(days BETWEEN 1 AND 30),
 fields jsonb NOT NULL CHECK(jsonb_typeof(fields)='array' AND jsonb_array_length(fields)<=10),
 PRIMARY KEY(tenant,sku,revision),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);

CREATE TABLE purchase_answers(
 tenant uuid NOT NULL,buyer uuid NOT NULL,request_id uuid NOT NULL,sku uuid NOT NULL,revision integer NOT NULL,
 sealed text NOT NULL,key_version integer NOT NULL CHECK(key_version>=1),
 expires_at timestamptz NOT NULL,
 PRIMARY KEY(tenant,buyer,request_id),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku,revision) REFERENCES purchase_forms(tenant,sku,revision)
);
CREATE INDEX purchase_answer_expiry ON purchase_answers(expires_at);
CREATE INDEX purchase_answer_key ON purchase_answers(tenant,key_version);

CREATE TABLE purchase_answer_reads(
 tenant uuid NOT NULL,order_id uuid NOT NULL,actor uuid NOT NULL,revealed boolean NOT NULL,
 accessed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX answer_reads_recent ON purchase_answer_reads(tenant,order_id,accessed_at DESC);
ALTER TABLE purchase_forms ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_answers ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_answer_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON purchase_forms FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON purchase_answers FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON purchase_answer_reads FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK (current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON purchase_forms,purchase_answer_reads TO accthub_runtime;
GRANT SELECT,INSERT,DELETE,UPDATE(sealed,key_version) ON purchase_answers TO accthub_runtime;
