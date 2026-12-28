-- 域名先由代理证明归属，再由父店审核。部署配置中的域名始终独立管理。
CREATE TABLE branch_policy (
 tenant uuid PRIMARY KEY REFERENCES tenants(tenant),
 rules jsonb NOT NULL CHECK(jsonb_typeof(rules)='object'),
 revision integer NOT NULL CHECK(revision>0),
 actor uuid NOT NULL, FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE branch_domains (
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 tenant uuid NOT NULL, agent uuid NOT NULL, FOREIGN KEY(tenant,agent) REFERENCES branches(parent,agent),
 hostname text NOT NULL CHECK(lower(hostname)=hostname),
 token uuid NOT NULL DEFAULT gen_random_uuid(),
 verified boolean NOT NULL DEFAULT false, approved_at timestamptz,
 primary_host boolean NOT NULL DEFAULT false, revoked boolean NOT NULL DEFAULT false,
 expires_at timestamptz, note text NOT NULL DEFAULT '', removed boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX branch_domains_agent ON branch_domains(tenant,agent,hostname) WHERE NOT removed;
CREATE UNIQUE INDEX branch_domains_host ON branch_domains(hostname) WHERE NOT removed AND NOT revoked AND approved_at IS NOT NULL;
CREATE UNIQUE INDEX branch_domains_primary ON branch_domains(tenant,agent) WHERE NOT removed AND primary_host;
CREATE INDEX branch_domains_lookup ON branch_domains(hostname) WHERE NOT removed;
GRANT USAGE ON SEQUENCE branch_domains_id_seq TO accthub_runtime;
CREATE TABLE branch_payments (
 tenant uuid NOT NULL, provider text NOT NULL, actor uuid NOT NULL,
 enabled boolean NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(tenant,provider), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE branch_controls (
 tenant uuid NOT NULL, buyer uuid NOT NULL, actor uuid NOT NULL, level integer CHECK(level BETWEEN 1 AND 3),
 allow_payment boolean,allow_private boolean, frozen_version integer,
 PRIMARY KEY(tenant,buyer), FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT,UPDATE ON branch_domains,branch_policy,branch_payments,branch_controls TO accthub_runtime;
ALTER TABLE branch_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_policy ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_payments ENABLE ROW LEVEL SECURITY;
ALTER TABLE branch_controls ENABLE ROW LEVEL SECURITY;
CREATE POLICY domain_read ON branch_domains FOR SELECT TO accthub_runtime USING (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY domain_write ON branch_domains FOR ALL TO accthub_runtime USING (current_setting('accthub.tenant',true)=tenant::text) WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
CREATE POLICY policy_read ON branch_policy FOR SELECT TO accthub_runtime USING (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY policy_write ON branch_policy FOR ALL TO accthub_runtime USING (current_setting('accthub.tenant',true)=tenant::text) WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
CREATE POLICY payment_scope ON branch_payments FOR ALL TO accthub_runtime USING (current_setting('accthub.tenant',true)=tenant::text) WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
CREATE POLICY control_read ON branch_controls FOR SELECT TO accthub_runtime USING (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY control_write ON branch_controls FOR ALL TO accthub_runtime USING (current_setting('accthub.tenant',true)=tenant::text) WITH CHECK(current_setting('accthub.tenant',true)=tenant::text);
CREATE OR REPLACE FUNCTION effective_discount(t uuid,b uuid) RETURNS integer LANGUAGE sql STABLE AS $$
 SELECT greatest(0,
 (SELECT bps FROM reseller_rates WHERE tenant=t AND buyer=b ORDER BY version DESC LIMIT 1),
 (SELECT max(discount_bps) FROM tier_upgrades WHERE tenant=t AND buyer=b),
 (SELECT CASE WHEN c.enabled THEN c.discount_bps ELSE 0 END FROM branch_controls r JOIN tier_configs c USING(tenant,level)
 WHERE r.tenant=t AND r.buyer=b ORDER BY c.version DESC LIMIT 1))
$$;
