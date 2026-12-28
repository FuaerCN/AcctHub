-- 订单售后沿用原有质保事件，普通咨询单独存储，不制造虚构订单。
CREATE TABLE support_tickets (
 tenant uuid NOT NULL, id integer GENERATED ALWAYS AS IDENTITY,
 buyer uuid NOT NULL, order_id uuid, subject text NOT NULL CHECK(length(btrim(subject)) BETWEEN 1 AND 200),
 topic text NOT NULL CHECK(topic IN ('after_sale','order_issue','account_issue','recharge','other')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
 CHECK(topic <> 'after_sale' OR order_id IS NOT NULL)
);
CREATE UNIQUE INDEX support_order_thread ON support_tickets(tenant,order_id) WHERE topic='after_sale';
CREATE INDEX support_inbox ON support_tickets(tenant,buyer,id DESC);
CREATE TABLE support_messages (
 tenant uuid NOT NULL, ticket_id integer NOT NULL, revision integer NOT NULL CHECK(revision>0),
 actor uuid NOT NULL, staff boolean NOT NULL, action text NOT NULL CHECK(action IN ('message','close')),
 body text NOT NULL CHECK(length(body)<=1500 AND (action='close' OR length(btrim(body))>0)),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,ticket_id,revision),
 FOREIGN KEY(tenant,ticket_id) REFERENCES support_tickets(tenant,id),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
INSERT INTO support_tickets(tenant,buyer,order_id,subject,topic,created_at)
 SELECT p.tenant,p.buyer,p.id,left(coalesce(nullif(btrim(p.title),''),p.id::text),200),'after_sale',e.created_at
 FROM support_events e JOIN purchases p ON (p.tenant,p.id)=(e.tenant,e.order_id) WHERE e.revision=1;
ALTER TABLE support_tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE support_messages ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON support_tickets FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON support_messages FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON support_tickets,support_messages TO accthub_runtime;
-- 普通咨询写入前锁定工单，触发器禁止改写历史。
GRANT UPDATE(id) ON support_tickets TO accthub_runtime;
CREATE TRIGGER ticket_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON support_tickets
 FOR EACH STATEMENT EXECUTE FUNCTION freeze_support_events();
CREATE TRIGGER message_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON support_messages
 FOR EACH STATEMENT EXECUTE FUNCTION freeze_support_events();
