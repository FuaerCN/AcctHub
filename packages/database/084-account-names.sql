-- 老账号继续使用邮箱前缀，首次编辑后显示自定义昵称。
ALTER TABLE accounts ADD COLUMN display_name text
 CHECK(display_name IS NULL OR (btrim(display_name)=display_name AND length(display_name) BETWEEN 2 AND 32 AND display_name !~ '[[:cntrl:]]'));

-- 旧账号的注册时间未知，仅给新建账号记录。
ALTER TABLE accounts ADD COLUMN registered_at timestamptz;
ALTER TABLE accounts ALTER COLUMN registered_at SET DEFAULT clock_timestamp();

-- 同一店铺跨域工作台的短期票据。源会话注销时立即失效。
CREATE TABLE account_sso (
  digest text PRIMARY KEY,
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  session_id uuid NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  target text NOT NULL,
  challenge text NOT NULL,
  expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '60 seconds',
  FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX account_sso_expiry ON account_sso(expires_at);
CREATE INDEX account_sso_owner ON account_sso(session_id);
GRANT SELECT,INSERT,DELETE ON account_sso TO accthub_runtime;
ALTER TABLE account_sso ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON account_sso FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
