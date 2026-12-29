-- 按店铺、商品、UTC 日汇总，不写访客标识。
CREATE TABLE product_views (
 tenant uuid NOT NULL, sku uuid NOT NULL, day date NOT NULL, hits bigint NOT NULL CHECK(hits>0),
 PRIMARY KEY(tenant,day,sku), FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
ALTER TABLE product_views ENABLE ROW LEVEL SECURITY;
CREATE POLICY views_scope ON product_views TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(hits) ON product_views TO accthub_runtime;
