CREATE TABLE statement_checks(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant uuid NOT NULL REFERENCES tenants(tenant),
 actor uuid,day date NOT NULL,channel text NOT NULL CHECK(channel IN ('stripe','alipay','epay','usdt')),
 checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),digest text NOT NULL,
 local_count integer NOT NULL,remote_count integer NOT NULL,issues integer NOT NULL,
 samples jsonb NOT NULL,FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON statement_checks TO accthub_runtime;
CREATE INDEX statement_recent ON statement_checks(tenant,channel,day,checked_at DESC);
CREATE TRIGGER statement_alert AFTER INSERT ON statement_checks FOR EACH ROW WHEN(NEW.issues>0) EXECUTE FUNCTION notice_created();
CREATE OR REPLACE FUNCTION notice_created() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='pause_log' THEN
 INSERT INTO operator_notices(tenant,topic) VALUES(NEW.tenant,CASE WHEN NEW.paused THEN 'paused' ELSE 'resumed' END);
 ELSE
 INSERT INTO operator_notices(tenant,topic) VALUES(NEW.tenant,'finance');
 END IF;
 RETURN NEW;
END $$;
