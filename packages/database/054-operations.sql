CREATE TABLE admin_access (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant uuid NOT NULL,actor uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('read','export')),
 area text NOT NULL CHECK(area ~ '^[a-z-]{1,40}$'),
 records integer CHECK(records BETWEEN 0 AND 1000000),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX access_recent ON admin_access(tenant,created_at DESC,id);
GRANT INSERT,SELECT ON admin_access TO accthub_runtime;
ALTER TABLE mail_outbox DROP CONSTRAINT mail_outbox_kind_check,
 ADD CHECK(kind IN ('registered','reset','changed','guest','restock','expiry','alert'));
CREATE TABLE operator_notices (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant uuid NOT NULL REFERENCES tenants(tenant),
 topic text NOT NULL CHECK(topic IN ('finance','paused','resumed')),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 queued_at timestamptz
);
CREATE INDEX operator_wait ON operator_notices(created_at,id) WHERE queued_at IS NULL;
GRANT SELECT,UPDATE(queued_at) ON operator_notices TO accthub_runtime;
CREATE FUNCTION notice_created() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='finance_alerts' THEN
 INSERT INTO operator_notices(tenant,topic) VALUES(NEW.tenant,'finance');
 ELSE
 INSERT INTO operator_notices(tenant,topic) VALUES(NEW.tenant,CASE WHEN NEW.paused THEN 'paused' ELSE 'resumed' END);
 END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION notice_created() FROM PUBLIC;
CREATE TRIGGER notice_alert AFTER INSERT ON finance_alerts FOR EACH ROW EXECUTE FUNCTION notice_created();
CREATE TRIGGER notice_pause AFTER INSERT ON pause_log FOR EACH ROW EXECUTE FUNCTION notice_created();
