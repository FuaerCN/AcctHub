-- 商店导航按店铺保存，分类使用稳定的商品目录键，改名不改变库存。
CREATE TABLE shop_navigation (
 tenant uuid PRIMARY KEY REFERENCES tenants(tenant),
 revision integer NOT NULL CHECK(revision>0), actor uuid NOT NULL,
 sections jsonb NOT NULL CHECK(jsonb_typeof(sections)='array'),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE shop_navigation ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON shop_navigation FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE ON shop_navigation TO accthub_runtime;
