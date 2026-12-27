ALTER TABLE offers ADD COLUMN service_days integer NOT NULL DEFAULT 0,
 ADD CHECK(service_days BETWEEN 0 AND 3650 AND (service_days=0 OR kind='card'));
ALTER TABLE accounts ADD COLUMN seat_lang text NOT NULL DEFAULT 'zh-CN'
 CHECK(seat_lang IN ('zh-CN','zh-TW','en','ja','ko'));

CREATE TABLE seat_terms (
 tenant uuid NOT NULL, order_id uuid NOT NULL,
 service_days integer NOT NULL CHECK(service_days BETWEEN 1 AND 3650),
 expires_at timestamptz NOT NULL, notified_at timestamptz,
 PRIMARY KEY(tenant,order_id),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
CREATE INDEX seat_expiry ON seat_terms(expires_at,tenant,order_id) WHERE notified_at IS NULL;
CREATE INDEX seat_pending ON purchases(tenant,sku) WHERE state='reserved' AND kind='card';
GRANT SELECT,UPDATE(notified_at) ON seat_terms TO accthub_runtime;

-- 每个服务日固定为 24 小时，跨夏令时也不改变服务时长。
CREATE FUNCTION record_seat_term() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 INSERT INTO seat_terms(tenant,order_id,service_days,expires_at)
 SELECT NEW.tenant,NEW.id,service_days,NEW.finished_at+service_days*interval '24 hours'
 FROM offers WHERE tenant=NEW.tenant AND sku=NEW.sku AND service_days>0 FOR SHARE;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION record_seat_term() FROM PUBLIC;
CREATE TRIGGER purchase_seat AFTER INSERT OR UPDATE OF state ON purchases
 FOR EACH ROW WHEN (NEW.state='claimed' AND NEW.kind='card') EXECUTE FUNCTION record_seat_term();

-- 到期不释放凭据。售后换卡仍允许旧卡永久隔离。
CREATE FUNCTION protect_seat_card() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT FROM seat_terms WHERE tenant=OLD.tenant AND order_id=OLD.order_id)
 AND (NEW.corrupted_at IS NULL OR NEW.original_order_id IS DISTINCT FROM OLD.order_id)
 THEN RAISE EXCEPTION '已交付的合租凭据只能隔离'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER seat_card BEFORE UPDATE OF order_id ON stock_cards
 FOR EACH ROW WHEN (OLD.order_id IS NOT NULL AND NEW.order_id IS DISTINCT FROM OLD.order_id)
 EXECUTE FUNCTION protect_seat_card();
ALTER TABLE mail_outbox DROP CONSTRAINT mail_outbox_kind_check,
 ADD CHECK(kind IN ('registered','reset','changed','guest','restock','expiry'));
