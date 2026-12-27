-- 旧的试验会话没有可核验的账号归属，切换后全部失效。
DROP TABLE store_sessions;

CREATE TABLE tenants (
  tenant uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,47}$')
);
CREATE TABLE accounts (
  tenant uuid NOT NULL REFERENCES tenants(tenant),
  buyer uuid NOT NULL DEFAULT gen_random_uuid(),
  email text NOT NULL CHECK (lower(btrim(email)) = email AND length(email) BETWEEN 3 AND 254),
  role text NOT NULL DEFAULT 'member' CHECK(role IN ('admin','agent','member')),
  password_hash text NOT NULL,
  PRIMARY KEY (tenant,buyer),
  UNIQUE (tenant,email)
);
CREATE TABLE sessions (
  digest text PRIMARY KEY,
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  expires_at timestamptz NOT NULL,
  FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX sessions_owner ON sessions (tenant,buyer);
CREATE INDEX sessions_expiry ON sessions (expires_at);
CREATE TABLE auth_limits (
  scope text PRIMARY KEY,
  attempts integer NOT NULL,
  expires_at timestamptz NOT NULL
);
CREATE INDEX auth_limits_expiry ON auth_limits (expires_at);
