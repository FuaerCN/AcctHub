-- 上游连接仅引用部署时托管的凭据。移除后仍保留采购历史和原号恢复能力。
ALTER TABLE upstream_source_settings ADD COLUMN archived boolean NOT NULL DEFAULT false,
 ADD COLUMN creation_key uuid,
 ADD CHECK(NOT (archived AND enabled));
CREATE UNIQUE INDEX upstream_creation_key ON upstream_source_settings(tenant,creation_key) WHERE creation_key IS NOT NULL;

CREATE TABLE upstream_rescues(
tenant uuid NOT NULL,order_id uuid NOT NULL,actor uuid NOT NULL,request_id uuid NOT NULL,
ticket integer, revision integer NOT NULL, note text NOT NULL CHECK(length(note)<=500),
applied_at timestamptz,mail text CHECK(mail IN ('sent','disabled','failed')),
PRIMARY KEY(tenant,request_id),
FOREIGN KEY(tenant,request_id) REFERENCES upstream_orders(tenant,request_id),
FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
FOREIGN KEY(tenant,ticket) REFERENCES support_tickets(tenant,id),
CHECK ((ticket IS NULL AND revision=0) OR (ticket IS NOT NULL AND revision>0))
);
CREATE INDEX rescue_order ON upstream_rescues(tenant,order_id,revision);
ALTER TABLE upstream_rescues ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON upstream_rescues FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(applied_at,mail) ON upstream_rescues TO accthub_runtime;
