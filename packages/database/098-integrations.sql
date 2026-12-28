-- 独立于部署端的身份邮件和平台事件，同步收集商家订阅，异步按配置版本投递。
CREATE TABLE integration_settings(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant uuid NOT NULL,buyer uuid NOT NULL,
 seq integer GENERATED ALWAYS AS IDENTITY UNIQUE,
 kind text NOT NULL CHECK(kind IN ('mail','ai','notify','hook')),
 revision integer NOT NULL DEFAULT 1,settings jsonb NOT NULL,
 key_version integer,sealed text,updated timestamptz NOT NULL DEFAULT clock_timestamp(),
 CHECK((key_version IS NULL)=(sealed IS NULL)), UNIQUE(tenant,seq),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
CREATE UNIQUE INDEX integration_single ON integration_settings(tenant,kind) WHERE kind<>'hook';
CREATE TABLE integration_deliveries(
 id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 tenant uuid NOT NULL,seq integer NOT NULL,revision integer NOT NULL,
 scene text NOT NULL,reference text NOT NULL DEFAULT '',recipient text NOT NULL DEFAULT '',
 subject text NOT NULL DEFAULT '',provider text NOT NULL DEFAULT '',status text NOT NULL DEFAULT 'ready',
 attempts integer NOT NULL DEFAULT 0,due timestamptz NOT NULL DEFAULT clock_timestamp(),
 http_status integer,created timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,seq) REFERENCES integration_settings(tenant,seq)
);
CREATE INDEX integration_due ON integration_deliveries(due,id) WHERE status IN ('ready','leased');
CREATE INDEX integration_history ON integration_deliveries(tenant,seq,id DESC);
GRANT SELECT,INSERT,UPDATE ON integration_settings,integration_deliveries TO accthub_runtime;
CREATE FUNCTION capture_integration() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE ev text; ref text; recipient text:='';
BEGIN
 IF TG_TABLE_NAME='hook_deliveries' THEN
  ev:=CASE NEW.state WHEN 'reserved' THEN 'order.created' WHEN 'claimed' THEN 'order.delivered' ELSE 'order.refunded' END;
  ref:=NEW.order_id::text;
  IF ev='order.delivered' THEN
   SELECT a.email INTO recipient FROM purchases p JOIN accounts a USING(tenant,buyer) WHERE p.tenant=NEW.tenant AND p.id=NEW.order_id;
  END IF;
 ELSIF TG_TABLE_NAME='notifications' THEN
  IF NEW.kind<>'restock' THEN RETURN NEW; END IF;
  ev:='mail.restock';ref:=NEW.sku::text;
  SELECT a.email INTO recipient FROM accounts a WHERE a.tenant=NEW.tenant AND a.buyer=NEW.buyer;
 ELSIF TG_TABLE_NAME='offers' THEN
  INSERT INTO integration_deliveries(tenant,seq,revision,scene,reference)
  SELECT tenant,seq,revision,t.ev,NEW.sku::text FROM integration_settings s
  CROSS JOIN LATERAL (SELECT CASE WHEN NEW.available>0 AND OLD.available=0 THEN 'restock'
    WHEN OLD.available>(s.settings->>'low_stock_threshold')::integer AND NEW.available<=(s.settings->>'low_stock_threshold')::integer THEN 'low_stock' END AS ev) t
  WHERE tenant=NEW.tenant AND kind='notify' AND (settings->'events') ? t.ev;
  RETURN NEW;
 ELSIF TG_TABLE_NAME='withdrawals' THEN ev:='withdrawal';ref:=NEW.id::text;
 ELSIF TG_TABLE_NAME='upstream_orders' THEN ev:='upstream_alert';ref:=NEW.request_id::text;
 ELSE ev:='new_ticket';ref:=NEW.id::text;
 END IF;
 INSERT INTO integration_deliveries(tenant,seq,revision,scene,reference,recipient)
 SELECT tenant,seq,revision,CASE WHEN kind='notify' AND ev='order.created' THEN 'new_order' ELSE ev END,ref,
 CASE WHEN kind='mail' THEN coalesce(recipient,'') ELSE '' END
 FROM integration_settings WHERE tenant=NEW.tenant AND (
  (kind='hook' AND settings->>'enabled'='true' AND (settings->'events') ? ev)
  OR (kind='notify' AND (settings->'events') ? (CASE WHEN ev='order.created' THEN 'new_order' ELSE ev END))
  OR (kind='mail' AND settings->>'enabled'='true' AND
   ((ev='order.delivered' AND settings->>'auto_send_order'='true') OR (ev='mail.restock' AND settings->>'auto_send_restock'='true'))));
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION capture_integration() FROM PUBLIC;
CREATE TRIGGER integration_order AFTER INSERT ON hook_deliveries FOR EACH ROW EXECUTE FUNCTION capture_integration();
CREATE TRIGGER integration_inventory AFTER UPDATE OF available ON offers FOR EACH ROW WHEN (NEW.available<>OLD.available) EXECUTE FUNCTION capture_integration();
CREATE TRIGGER integration_restock AFTER INSERT ON notifications FOR EACH ROW EXECUTE FUNCTION capture_integration();
CREATE TRIGGER integration_ticket AFTER INSERT ON support_tickets FOR EACH ROW EXECUTE FUNCTION capture_integration();
CREATE TRIGGER integration_withdraw AFTER INSERT ON withdrawals FOR EACH ROW EXECUTE FUNCTION capture_integration();
CREATE TRIGGER integration_supplier AFTER UPDATE OF state ON upstream_orders FOR EACH ROW WHEN (NEW.state<>OLD.state AND NEW.state IN ('unknown','rejected','review')) EXECUTE FUNCTION capture_integration();
