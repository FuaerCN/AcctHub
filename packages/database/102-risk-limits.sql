ALTER TABLE fulfillment_limits
 ADD COLUMN hourly integer NOT NULL DEFAULT 0 CHECK(hourly BETWEEN 0 AND 50000),
 ADD COLUMN per_ip integer NOT NULL DEFAULT 0 CHECK(per_ip BETWEEN 0 AND 100),
 ADD COLUMN per_buyer integer NOT NULL DEFAULT 0 CHECK(per_buyer BETWEEN 0 AND 100),
 ADD COLUMN units integer NOT NULL DEFAULT 0 CHECK(units BETWEEN 0 AND 1000),
 ADD COLUMN alerts text NOT NULL DEFAULT '' CHECK(length(alerts)<=500);
CREATE TABLE order_blocks(
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 tenant uuid NOT NULL,actor uuid NOT NULL,network cidr NOT NULL,
 reason text NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(tenant,network),FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE order_blocks ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON order_blocks FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
GRANT SELECT,INSERT,DELETE ON order_blocks TO accthub_runtime;
GRANT USAGE ON SEQUENCE order_blocks_id_seq TO accthub_runtime;
ALTER TABLE checkouts ADD COLUMN source_address inet;
CREATE INDEX checkout_pending_source ON checkouts(tenant,source_address,created_at) WHERE state='pending';
