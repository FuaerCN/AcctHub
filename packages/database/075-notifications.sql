-- 商品提醒采用触发后消费的一次性订阅。通知仅引用 SKU，商品撤下后不再展示。
CREATE TABLE price_alerts (
 tenant uuid NOT NULL,buyer uuid NOT NULL,sku uuid NOT NULL,
 target bigint NOT NULL CHECK(target>0),
 lang text NOT NULL CHECK(lang IN ('zh-CN','zh-TW','en','ja','ko')),
 mail boolean NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,sku),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE INDEX price_alert_due ON price_alerts(tenant,sku,target);
CREATE TABLE notifications (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant uuid NOT NULL,buyer uuid NOT NULL,sku uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('restock','price')),
 cents bigint CHECK(cents>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((kind='price')=(cents IS NOT NULL)),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE INDEX buyer_notifications ON notifications(tenant,buyer,created_at DESC,id);
CREATE TABLE notification_reads (
 tenant uuid NOT NULL,buyer uuid NOT NULL,
 message text NOT NULL CHECK(length(message) BETWEEN 1 AND 128),
 read_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,message),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE price_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE notification_reads ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON price_alerts FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON notifications FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON notification_reads FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,DELETE,UPDATE(target,lang,mail) ON price_alerts TO accthub_runtime;
GRANT SELECT,INSERT ON notifications,notification_reads TO accthub_runtime;
ALTER TABLE mail_outbox DROP CONSTRAINT mail_outbox_kind_check,
 ADD CHECK(kind IN ('registered','reset','changed','guest','restock','expiry','alert','price'));
