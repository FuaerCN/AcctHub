-- 每次结算使用独立买家，邮箱仅用于核验归属，不作为访问凭证。
CREATE TABLE guest_receipts (
 tenant uuid NOT NULL,
 buyer uuid NOT NULL,
 sku uuid NOT NULL,
 email text NOT NULL,
 digest text NOT NULL UNIQUE,
 passphrase text,
 request_id uuid,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 member uuid,
 PRIMARY KEY (tenant,buyer),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,member) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE INDEX guest_mailbox ON guest_receipts(tenant,email,created_at);
CREATE INDEX guest_owner ON guest_receipts(tenant,member) WHERE member IS NOT NULL;
CREATE TABLE guest_links (
 tenant uuid NOT NULL,
 member uuid NOT NULL,
 email text NOT NULL,
 digest text NOT NULL,
 issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,member),
 FOREIGN KEY(tenant,member) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE guest_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY guest_scope ON guest_receipts TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY link_scope ON guest_links TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT, INSERT, UPDATE(request_id,digest,member) ON guest_receipts TO accthub_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON guest_links TO accthub_runtime;
