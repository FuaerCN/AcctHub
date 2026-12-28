-- 分店的导航与展示设置仅由该店管理员写入，按版本提交。
CREATE TABLE branch_preferences (
 tenant uuid PRIMARY KEY REFERENCES tenants(tenant),
 revision integer NOT NULL CHECK(revision>0),
 settings jsonb NOT NULL CHECK(jsonb_typeof(settings)='object' AND octet_length(settings::text)<=65536)
);
ALTER TABLE branch_preferences ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON branch_preferences FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
GRANT SELECT,INSERT,UPDATE ON branch_preferences TO accthub_runtime;
