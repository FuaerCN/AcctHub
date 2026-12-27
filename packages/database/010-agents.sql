CREATE TABLE agent_grants (
 tenant uuid NOT NULL, buyer uuid NOT NULL, granted_by uuid NOT NULL,
 granted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant,buyer),
 FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY (tenant,granted_by) REFERENCES accounts(tenant,buyer)
);
