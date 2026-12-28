-- 分店默认不能采购外部库存。撤权不影响原号查询和已付款的履约。
CREATE TABLE upstream_permissions (
 tenant uuid NOT NULL,branch uuid PRIMARY KEY REFERENCES branches(branch),
 actor uuid NOT NULL, enabled boolean NOT NULL, revision int NOT NULL CHECK(revision>0),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE upstream_permissions ENABLE ROW LEVEL SECURITY;
CREATE POLICY parent_scope ON upstream_permissions FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text AND EXISTS(
  SELECT FROM branches b WHERE b.parent=upstream_permissions.tenant AND b.branch=upstream_permissions.branch));
GRANT SELECT,INSERT,UPDATE(actor,enabled,revision,changed_at) ON upstream_permissions TO accthub_runtime;
CREATE VIEW upstream_blocked WITH (security_barrier=true) AS
 WITH RECURSIVE blocked(tenant) AS (
  SELECT b.branch FROM branches b LEFT JOIN upstream_permissions u ON u.tenant=b.parent AND u.branch=b.branch
   WHERE u.enabled IS NOT TRUE
  UNION
  SELECT b.branch FROM branches b JOIN blocked p ON p.tenant=b.parent
 )
 SELECT tenant FROM blocked WHERE current_setting('accthub.tenant',true) IN ('system',tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='upstream_permissions'::regclass),'USAGE');
GRANT SELECT ON upstream_blocked TO accthub_runtime;

-- 最多一个后继请求。每次切换保留原请求、实际来源及原单号，禁止覆盖失败记录。
ALTER TABLE upstream_orders
 ADD COLUMN binding_key text,
 ADD COLUMN fallback_of uuid,
 ADD COLUMN check_at timestamptz NOT NULL DEFAULT (clock_timestamp()+interval '1 minute'),
 ADD COLUMN checks int NOT NULL DEFAULT 0 CHECK(checks>=0),
 ADD UNIQUE(tenant,fallback_of),
 ADD FOREIGN KEY(tenant,fallback_of) REFERENCES upstream_orders(tenant,request_id),
 ADD CHECK(fallback_of IS NULL OR (fallback_of<>request_id AND binding_key IS NOT NULL));
CREATE INDEX upstream_recheck ON upstream_orders(check_at,tenant,request_id) WHERE state='unknown';
GRANT UPDATE(check_at,checks) ON upstream_orders TO accthub_runtime;
CREATE FUNCTION verify_external_purchase() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT FROM upstream_blocked WHERE tenant=NEW.tenant) OR
    (NEW.fallback_of IS NOT NULL AND NOT EXISTS(
      SELECT FROM upstream_orders p WHERE p.tenant=NEW.tenant AND p.request_id=NEW.fallback_of
      AND p.state='rejected' AND p.sku=NEW.sku AND p.cents>=NEW.cents AND p.binding_key=NEW.binding_key
      AND p.source<>NEW.source))
 THEN RAISE EXCEPTION '外采授权或切换依据无效'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER verify_external_purchase BEFORE INSERT ON upstream_orders FOR EACH ROW EXECUTE FUNCTION verify_external_purchase();
