-- 来源凭据和可访问地址仍由部署端托管。控制台仅保存站内设置和版本化采购规则。
CREATE TABLE upstream_source_settings (
 tenant uuid NOT NULL, source text NOT NULL, version integer NOT NULL CHECK(version>0),
 actor uuid NOT NULL, name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 100), enabled boolean NOT NULL,
 threshold bigint NOT NULL CHECK(threshold>=0), created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,source,version), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE upstream_route_changes (
 tenant uuid NOT NULL, sku uuid NOT NULL, version integer NOT NULL CHECK(version>0),
 actor uuid NOT NULL, choices jsonb NOT NULL CHECK(jsonb_typeof(choices)='array' AND jsonb_array_length(choices)<=4),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,sku,version), FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE upstream_sync_logs (
 tenant uuid NOT NULL, id integer GENERATED ALWAYS AS IDENTITY, source text NOT NULL, actor uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(), duration_ms integer NOT NULL CHECK(duration_ms>=0),
 total integer NOT NULL CHECK(total>=0), sold_out integer NOT NULL CHECK(sold_out>=0), succeeded boolean NOT NULL,
 balance bigint CHECK(balance>=0), PRIMARY KEY(tenant,id), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX upstream_last_sync ON upstream_sync_logs(tenant,source,id DESC);
CREATE TABLE upstream_item_settings (
 tenant uuid NOT NULL, source text NOT NULL, remote_sku text NOT NULL, actor uuid NOT NULL,
 ignored boolean NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,source,remote_sku), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE upstream_source_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_route_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_sync_logs ENABLE ROW LEVEL SECURITY;
ALTER TABLE upstream_item_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON upstream_source_settings FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON upstream_route_changes FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON upstream_sync_logs FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON upstream_item_settings FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON upstream_source_settings,upstream_route_changes,upstream_sync_logs,upstream_item_settings TO accthub_runtime;
GRANT UPDATE(actor,ignored,created_at) ON upstream_item_settings TO accthub_runtime;
