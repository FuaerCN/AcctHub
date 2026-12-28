-- 不在操作日志写入卡密、搜索串、指纹或导出内容。
CREATE TABLE stock_access_events (
 tenant uuid NOT NULL,id bigint GENERATED ALWAYS AS IDENTITY,
 actor uuid NOT NULL,action text NOT NULL CHECK(action IN ('cardExport','cardLookup','manualConfirm')),
 sku uuid,order_id uuid,quantity integer NOT NULL CHECK(quantity>=0),
 note text NOT NULL DEFAULT '' CHECK(length(note)<=500),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id),FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
ALTER TABLE stock_access_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON stock_access_events FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
GRANT SELECT,INSERT ON stock_access_events TO accthub_runtime;
GRANT USAGE ON SEQUENCE stock_access_events_id_seq TO accthub_runtime;
