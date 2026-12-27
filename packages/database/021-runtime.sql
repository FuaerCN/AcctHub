-- 仅允许触发器维护投影。固定查找路径，独立运行账号不能改写凭证和余额。
ALTER FUNCTION ledger_apply() SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp;
CREATE FUNCTION lock_ledger_balance(owner_tenant text, wallet_account text) RETURNS bigint
 LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT cents FROM public.ledger_balances WHERE tenant=owner_tenant AND account=wallet_account FOR UPDATE
$$;
REVOKE EXECUTE ON FUNCTION lock_ledger_balance(text,text) FROM PUBLIC;

-- 专用集群安装。迁移账号创建无初始口令的运行角色，口令由部署时提供。
CREATE ROLE accthub_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
GRANT USAGE ON SCHEMA public TO accthub_runtime;
GRANT SELECT ON ALL TABLES IN SCHEMA public TO accthub_runtime;
GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO accthub_runtime;
GRANT EXECUTE ON FUNCTION lock_ledger_balance(text,text) TO accthub_runtime;
GRANT INSERT ON ledger_entries,commission_plan,commission_offsets,order_reversals,
 catalog_changes,site_changes,support_events,agent_grants,bundles,bundle_items,bundle_sales,finance_alerts TO accthub_runtime;
GRANT INSERT,UPDATE ON offers,purchases,stock_cards,vouchers,coupons,withdrawals,topups,alipay_topups,
 reseller_keys,group_sales,upstream_orders,finance_status,jobs,purchase_timeline,tenants,accounts TO accthub_runtime;
GRANT INSERT,UPDATE,DELETE ON agent_relations,sessions,auth_limits TO accthub_runtime;
