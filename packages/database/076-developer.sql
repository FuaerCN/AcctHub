-- 正式应用附属于代理当前密钥，应用只存摘要。沙箱没有真实订单和账户写入权限。
CREATE TABLE developer_apps(
 tenant uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),buyer uuid NOT NULL,
 label text NOT NULL CHECK(length(btrim(label)) BETWEEN 1 AND 64),
 sandbox boolean NOT NULL,parent uuid REFERENCES reseller_keys(id),digest text NOT NULL UNIQUE,
 scopes text[] NOT NULL CHECK(cardinality(scopes) BETWEEN 1 AND 6
   AND scopes <@ ARRAY['catalog','balance','purchase','order','delivery','support']::text[]),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 rotated_at timestamptz NOT NULL DEFAULT clock_timestamp(),revoked_at timestamptz,
 PRIMARY KEY(tenant,id), FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 CHECK(sandbox=(parent IS NULL))
);
CREATE INDEX developer_owner ON developer_apps(tenant,buyer,created_at DESC);
CREATE TABLE developer_calls(
 tenant uuid NOT NULL,app_id uuid NOT NULL,operation text NOT NULL,status integer NOT NULL CHECK(status BETWEEN 200 AND 599),
 occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),request_id uuid,
 FOREIGN KEY(tenant,app_id) REFERENCES developer_apps(tenant,id)
);
CREATE INDEX developer_recent ON developer_calls(tenant,app_id,occurred_at DESC);
CREATE TABLE developer_orders(
 tenant uuid NOT NULL,app_id uuid NOT NULL,request_id uuid NOT NULL,
 internal_id uuid NOT NULL UNIQUE,order_id uuid NOT NULL UNIQUE,
 PRIMARY KEY(tenant,app_id,request_id), FOREIGN KEY(tenant,app_id) REFERENCES developer_apps(tenant,id),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
CREATE TABLE developer_sandbox(
 tenant uuid NOT NULL,app_id uuid NOT NULL,request_id uuid NOT NULL,id uuid NOT NULL DEFAULT gen_random_uuid(),
 revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
 PRIMARY KEY(tenant,app_id,request_id), FOREIGN KEY(tenant,app_id) REFERENCES developer_apps(tenant,id)
);
DO $$
DECLARE entry text;
BEGIN
 FOREACH entry IN ARRAY ARRAY['developer_apps','developer_calls','developer_orders','developer_sandbox'] LOOP
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',entry);
   EXECUTE format($policy$CREATE POLICY tenant_scope ON %I FOR ALL TO accthub_runtime
    USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
    WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text))$policy$,entry);
 END LOOP;
END $$;
GRANT SELECT,INSERT ON developer_apps,developer_calls,developer_orders,developer_sandbox TO accthub_runtime;
GRANT UPDATE(parent,digest,rotated_at,revoked_at) ON developer_apps TO accthub_runtime;
GRANT UPDATE(revision) ON developer_sandbox TO accthub_runtime;
