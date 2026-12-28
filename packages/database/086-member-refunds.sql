-- 只允许删除没有财务、交易和其他依赖的空账号。删除记录保留操作者和目标标识，不记录邮箱。
CREATE TABLE member_removals(
 tenant uuid NOT NULL,buyer uuid NOT NULL,actor uuid NOT NULL,version integer NOT NULL CHECK(version>=0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 CHECK(actor<>buyer)
);
ALTER TABLE member_removals ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON member_removals FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
GRANT SELECT,INSERT ON member_removals TO accthub_runtime;
CREATE FUNCTION remove_empty_member() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF current_setting('accthub.tenant',true) IS DISTINCT FROM NEW.tenant::text
   OR NOT EXISTS(SELECT FROM public.accounts WHERE tenant=NEW.tenant AND buyer=NEW.actor AND role='admin')
 THEN RAISE EXCEPTION '管理员身份无效' USING ERRCODE='23514'; END IF;
 PERFORM 1 FROM public.accounts WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND role<>'admin'
  AND action_version=NEW.version FOR UPDATE;
 IF NOT FOUND OR EXISTS(SELECT FROM public.ledger_balances
   WHERE tenant=NEW.tenant::text AND account IN ('wallet:'||NEW.buyer,'promo:'||NEW.buyer))
   OR EXISTS(SELECT FROM public.ledger_entries WHERE tenant=NEW.tenant::text
   AND (debit IN ('wallet:'||NEW.buyer,'promo:'||NEW.buyer) OR credit IN ('wallet:'||NEW.buyer,'promo:'||NEW.buyer)))
   OR EXISTS(SELECT FROM public.purchases WHERE tenant=NEW.tenant AND buyer=NEW.buyer)
 THEN RAISE EXCEPTION '账号已有业务记录或版本已变化' USING ERRCODE='23514'; END IF;
 DELETE FROM public.sessions WHERE tenant=NEW.tenant AND buyer=NEW.buyer;
 DELETE FROM public.accounts WHERE tenant=NEW.tenant AND buyer=NEW.buyer;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION remove_empty_member() FROM PUBLIC;
CREATE TRIGGER remove_empty_member AFTER INSERT ON member_removals
 FOR EACH ROW EXECUTE FUNCTION remove_empty_member();

-- 策略按版本追加。每笔新退款只在冻结资金时选一次策略，后续变更不影响历史单。
CREATE TABLE refund_policies(
 tenant uuid NOT NULL,version integer NOT NULL CHECK(version>0),actor uuid NOT NULL,
 mode text NOT NULL CHECK(mode IN ('manual','automatic')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE refund_dispatch(
 tenant uuid NOT NULL,payment uuid PRIMARY KEY REFERENCES checkout_refunds(payment),
 version integer NOT NULL, next_try timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,version) REFERENCES refund_policies(tenant,version)
);
CREATE INDEX refund_dispatch_due ON refund_dispatch(next_try,payment);
ALTER TABLE refund_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE refund_dispatch ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON refund_policies FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON refund_dispatch FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON refund_policies,refund_dispatch TO accthub_runtime;
GRANT UPDATE(next_try) ON refund_dispatch TO accthub_runtime;
