ALTER TABLE purchases ADD COLUMN channel text NOT NULL DEFAULT 'store'
  CHECK (channel IN ('store','reseller'));

CREATE TABLE reseller_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  digest text NOT NULL UNIQUE,
  issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  revoked_at timestamptz,
  FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer)
);
CREATE UNIQUE INDEX reseller_active ON reseller_keys(tenant,buyer) WHERE revoked_at IS NULL;
