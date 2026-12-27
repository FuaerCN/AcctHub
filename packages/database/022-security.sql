ALTER TABLE sessions ADD COLUMN id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 ADD COLUMN created_at timestamptz NOT NULL DEFAULT clock_timestamp();

CREATE TABLE account_factors (
 tenant uuid NOT NULL,
 buyer uuid NOT NULL,
 sealed text NOT NULL,
 pending_session uuid REFERENCES sessions(id) ON DELETE CASCADE,
 expires_at timestamptz,
 last_step bigint,
 PRIMARY KEY (tenant,buyer),
 FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer),
 CHECK ((pending_session IS NULL)=(expires_at IS NULL)),
 CHECK ((pending_session IS NULL)=(last_step IS NOT NULL))
);

CREATE TABLE recovery_codes (
 tenant uuid NOT NULL,
 buyer uuid NOT NULL,
 digest text NOT NULL,
 PRIMARY KEY(tenant,buyer,digest),
 FOREIGN KEY(tenant,buyer) REFERENCES account_factors(tenant,buyer) ON DELETE CASCADE
);
GRANT SELECT,INSERT,UPDATE,DELETE ON account_factors,recovery_codes TO accthub_runtime;
