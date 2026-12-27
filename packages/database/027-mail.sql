CREATE TABLE password_resets (
 tenant uuid NOT NULL, buyer uuid NOT NULL, digest text NOT NULL UNIQUE,
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '15 minutes',
 PRIMARY KEY (tenant,buyer), FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE mail_outbox (
 id uuid PRIMARY KEY, tenant uuid NOT NULL, buyer uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('reset','registered','changed')),
 sealed text,
 status text NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','leased','sent','dead')),
 attempts integer NOT NULL DEFAULT 0,
 due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL,
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX mail_due ON mail_outbox(due_at,id) WHERE status IN ('ready','leased');
GRANT SELECT,INSERT,UPDATE,DELETE ON password_resets TO accthub_runtime;
GRANT SELECT,INSERT,UPDATE ON mail_outbox TO accthub_runtime;
