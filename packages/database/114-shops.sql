-- 店主可持有多家分店。域名、供货和工单均须匹配同一条开店记录。
ALTER TABLE branch_controls ADD COLUMN shop_limit integer NOT NULL DEFAULT 1 CHECK(shop_limit BETWEEN 0 AND 100);
ALTER TABLE branch_domains ADD COLUMN branch uuid;
UPDATE branch_domains d SET branch=b.branch FROM branches b WHERE (b.parent,b.agent)=(d.tenant,d.agent);
ALTER TABLE branch_domains ALTER COLUMN branch SET NOT NULL;
ALTER TABLE branch_domains DROP CONSTRAINT branch_domains_tenant_agent_fkey;
ALTER TABLE branch_escalations DROP CONSTRAINT branch_escalations_parent_agent_fkey;
ALTER TABLE consignment_offers DROP CONSTRAINT consignment_offers_parent_agent_fkey;
ALTER TABLE branches DROP CONSTRAINT branches_pkey, DROP CONSTRAINT branches_branch_key;
ALTER TABLE branches ADD PRIMARY KEY(branch), ADD UNIQUE(parent,agent,branch);
ALTER TABLE branch_domains ADD FOREIGN KEY(tenant,agent,branch) REFERENCES branches(parent,agent,branch);
ALTER TABLE branch_escalations ADD FOREIGN KEY(parent,agent,tenant) REFERENCES branches(parent,agent,branch);
ALTER TABLE consignment_offers ADD FOREIGN KEY(parent,agent,tenant) REFERENCES branches(parent,agent,branch);
DROP INDEX branch_domains_primary;
CREATE UNIQUE INDEX branch_domains_primary ON branch_domains(branch) WHERE NOT removed AND primary_host;

-- 父店只能读取已关联分店的公开标识，不放开分店 tenants 行的读写权限。
CREATE VIEW branch_directory WITH (security_barrier=true) AS
 SELECT t.tenant,t.slug,t.brand FROM branches b JOIN tenants t ON t.tenant=b.branch
 WHERE current_setting('accthub.tenant',true) IN ('system',b.parent::text);
GRANT SELECT ON branch_directory TO accthub_runtime;
