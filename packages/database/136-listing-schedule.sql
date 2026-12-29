CREATE TABLE listing_schedules(
 tenant uuid NOT NULL,actor uuid NOT NULL,id uuid NOT NULL,run_at timestamptz NOT NULL,
 command jsonb NOT NULL, state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applied','stale','cancelled')),
 PRIMARY KEY(tenant,id), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX listing_due ON listing_schedules(run_at,id) WHERE state='pending';
ALTER TABLE listing_schedules ENABLE ROW LEVEL SECURITY;
CREATE POLICY listing_scope ON listing_schedules TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(state) ON listing_schedules TO accthub_runtime;
