CREATE TABLE authenticator_items (
 tenant uuid NOT NULL,buyer uuid NOT NULL,id uuid NOT NULL,
 sealed text NOT NULL,key_version integer NOT NULL CHECK(key_version>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,id), FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE authenticator_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON authenticator_items FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
GRANT SELECT,INSERT,DELETE,UPDATE(sealed,key_version) ON authenticator_items TO accthub_runtime;
