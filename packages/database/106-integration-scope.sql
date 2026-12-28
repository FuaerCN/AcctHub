-- 登录前的发行方检查和投递任务由系统连接执行，管理请求只能操作当前租户。
ALTER TABLE integration_deliveries ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_scope ON integration_deliveries FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
ALTER TABLE integration_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_scope ON integration_settings FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
ALTER TABLE oidc_switches ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_scope ON oidc_switches FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
ALTER TABLE authenticator_items ENABLE ROW LEVEL SECURITY;
CREATE POLICY integration_scope ON authenticator_items FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
