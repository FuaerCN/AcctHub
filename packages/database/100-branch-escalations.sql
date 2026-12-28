-- 分店向父店发起独立咨询，不转发客户的私密消息和凭据。
CREATE TABLE branch_escalations(
 tenant uuid NOT NULL, ticket integer NOT NULL, parent uuid NOT NULL, agent uuid NOT NULL,
 parent_ticket integer NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,ticket), UNIQUE(parent,parent_ticket),
 FOREIGN KEY(tenant,ticket) REFERENCES support_tickets(tenant,id),
 FOREIGN KEY(parent,parent_ticket) REFERENCES support_tickets(tenant,id),
 FOREIGN KEY(parent,agent) REFERENCES branches(parent,agent)
);
GRANT SELECT,INSERT ON branch_escalations TO accthub_runtime;
ALTER TABLE branch_escalations ENABLE ROW LEVEL SECURITY;
CREATE POLICY escalation_read ON branch_escalations FOR SELECT TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY escalation_write ON branch_escalations FOR INSERT TO accthub_runtime
 WITH CHECK(current_setting('accthub.tenant',true)='system' AND EXISTS(
 SELECT 1 FROM branches b WHERE b.parent=branch_escalations.parent AND b.agent=branch_escalations.agent AND b.branch=branch_escalations.tenant));
