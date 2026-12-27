-- 仅运行账号使用此策略。无上下文时不返回租户行，写入也必须满足相同条件。
-- 三张早期账本和任务表的 tenant 为 text，其余使用 uuid。
DO $$
DECLARE
  target record;
BEGIN
  FOR target IN
    SELECT c.relname FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid
    WHERE c.relnamespace='public'::regnamespace AND c.relkind='r'
      AND a.attname='tenant' AND NOT a.attisdropped
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', target.relname);
    EXECUTE format($policy$
      CREATE POLICY tenant_scope ON public.%I FOR ALL TO accthub_runtime
      USING (current_setting('accthub.tenant',true) IN ('system',tenant::text))
      WITH CHECK (current_setting('accthub.tenant',true) IN ('system',tenant::text))
    $policy$, target.relname);
  END LOOP;
END $$;

-- 开店记录供父店审计，创建子店及外部身份握手均由平台流程执行。
ALTER TABLE branches ENABLE ROW LEVEL SECURITY;
CREATE POLICY branch_audit ON branches FOR SELECT TO accthub_runtime
 USING (current_setting('accthub.tenant',true) IN ('system',parent::text));
CREATE POLICY branch_create ON branches FOR INSERT TO accthub_runtime
 WITH CHECK (current_setting('accthub.tenant',true)='system');
ALTER TABLE oidc_flows ENABLE ROW LEVEL SECURITY;
CREATE POLICY identity_flow ON oidc_flows FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true)='system')
 WITH CHECK (current_setting('accthub.tenant',true)='system');

-- 视图沿用调用者权限，不能经表所有者读取其他店铺。
ALTER VIEW ledger_lines SET (security_invoker=true);
ALTER VIEW commission_debts SET (security_invoker=true);

-- 余额投影不授予运行账号更新权，专用锁函数必须先检查所属租户。
CREATE OR REPLACE FUNCTION lock_ledger_balance(owner_tenant text, wallet_account text) RETURNS bigint
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT cents FROM public.ledger_balances
 WHERE tenant=owner_tenant AND account=wallet_account
   AND (current_setting('accthub.tenant',true) IN ('system',owner_tenant)
        OR (session_user=current_user AND current_setting('role')='none'))
 FOR UPDATE
$$;
