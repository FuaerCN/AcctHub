-- 处理记录只允许追加。异常状态从业务事实读取，不能通过写备注消除。
CREATE TABLE desk_actions (
 tenant uuid NOT NULL,
 kind text NOT NULL CHECK (kind IN ('funding','payment','chain','refund','supply','fulfillment','support','inventory','finance','statement','mail','hook','job')),
 ref text NOT NULL CHECK (length(ref) BETWEEN 1 AND 256),
 revision integer NOT NULL CHECK (revision>0),
 actor uuid NOT NULL,
 action text NOT NULL CHECK (action IN ('take','escalate','review')),
 note text NOT NULL CHECK (length(btrim(note)) BETWEEN 1 AND 300),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant,kind,ref,revision),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE customer_notes (
 tenant uuid NOT NULL,
 buyer uuid NOT NULL,
 revision integer NOT NULL CHECK (revision>0),
 actor uuid NOT NULL,
 tag text NOT NULL CHECK (length(tag)<=40),
 note text NOT NULL CHECK (length(note)<=300),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (tenant,buyer,revision),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE desk_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_notes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON desk_actions FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY tenant_scope ON customer_notes FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE TRIGGER desk_actions_frozen BEFORE UPDATE OR DELETE OR TRUNCATE ON desk_actions
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER customer_notes_frozen BEFORE UPDATE OR DELETE OR TRUNCATE ON customer_notes
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
GRANT SELECT,INSERT ON desk_actions,customer_notes TO accthub_runtime;
CREATE INDEX desk_unresolved_jobs ON jobs(tenant,created_at) WHERE status IN ('dead','unknown');
CREATE INDEX desk_unresolved_mail ON mail_outbox(tenant,due_at) WHERE status='dead';
CREATE INDEX desk_unresolved_hooks ON hook_deliveries(tenant,due_at) WHERE status='dead';
CREATE INDEX desk_actions_recent ON desk_actions(tenant,created_at DESC);
