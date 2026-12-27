-- 每个租户的账号仅绑定一个外部身份，不使用邮箱自动关联账号。
CREATE TABLE oidc_links (
 tenant uuid NOT NULL,
 buyer uuid NOT NULL,
 issuer text NOT NULL,
 subject text NOT NULL,
 linked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer),
 UNIQUE(tenant,issuer,subject),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);

CREATE TABLE oidc_flows (
 digest text PRIMARY KEY,
 slug text NOT NULL REFERENCES tenants(slug),
 issuer text NOT NULL,
 client_id text NOT NULL,
 session_id uuid REFERENCES sessions(id) ON DELETE CASCADE,
 state text NOT NULL UNIQUE,
 nonce text NOT NULL,
 verifier text,
 subject text,
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '10 minutes'
);
CREATE INDEX oidc_expiry ON oidc_flows(expires_at);
GRANT SELECT,INSERT,DELETE ON oidc_links TO accthub_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON oidc_flows TO accthub_runtime;
GRANT UPDATE(linked_at) ON oidc_links TO accthub_runtime;
