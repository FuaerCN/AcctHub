CREATE TABLE member_password_changes(
 tenant uuid NOT NULL,actor uuid NOT NULL,buyer uuid NOT NULL,version int NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,version),FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE member_password_changes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON member_password_changes FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
GRANT SELECT,INSERT ON member_password_changes TO accthub_runtime;
