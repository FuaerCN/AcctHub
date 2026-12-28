-- 店铺默认值与商品例外独立存储。分店不能解除任何上级的限制。
CREATE TABLE guest_settings(
 tenant uuid PRIMARY KEY REFERENCES tenants(tenant),
 enabled boolean NOT NULL,
 allow_branches boolean NOT NULL,
 version integer NOT NULL CHECK(version>0),
 actor uuid NOT NULL,
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE guest_products(
 tenant uuid NOT NULL,
 sku uuid NOT NULL,
 enabled boolean NOT NULL,
 PRIMARY KEY(tenant,sku),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku) ON DELETE CASCADE
);
ALTER TABLE guest_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE guest_products ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON guest_settings FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant', true) IN ('system',tenant::text))
 WITH CHECK (current_setting('accthub.tenant', true)=tenant::text);
CREATE POLICY public_read ON guest_products FOR SELECT TO accthub_runtime
 USING (current_setting('accthub.tenant', true)='system');
CREATE POLICY tenant_scope ON guest_products FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant', true)=tenant::text)
 WITH CHECK (current_setting('accthub.tenant', true)=tenant::text);
GRANT SELECT,INSERT,UPDATE ON guest_settings TO accthub_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON guest_products TO accthub_runtime;

-- 只向分店公开自身是否被限制，不能读取其他租户的分销关系与策略详情。
CREATE VIEW guest_branch_limits WITH (security_barrier=true) AS
 WITH RECURSIVE blocked(tenant) AS (
   SELECT b.branch FROM branches b JOIN guest_settings g ON g.tenant=b.parent WHERE NOT g.allow_branches
   UNION
   SELECT b.branch FROM branches b JOIN blocked p ON p.tenant=b.parent
 )
 SELECT tenant FROM blocked WHERE current_setting('accthub.tenant',true) IN ('system',tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='guest_settings'::regclass),'USAGE');
GRANT SELECT ON guest_branch_limits TO accthub_runtime;
