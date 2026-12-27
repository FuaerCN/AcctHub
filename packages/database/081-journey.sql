-- 历史记录保持空值，不用现行商品说明推测当时承诺。
ALTER TABLE checkouts ADD COLUMN delivery_copy jsonb;
ALTER TABLE purchases ADD COLUMN delivery_copy jsonb;
CREATE FUNCTION capture_delivery_copy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   SELECT delivery_copy INTO NEW.delivery_copy FROM checkouts
   WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id AND sku=NEW.sku AND state='pending';
   IF FOUND THEN RETURN NEW; END IF;
 END IF;
 SELECT jsonb_build_object('description',description,'variant',variant,'family',family,'translations',translations)
 INTO NEW.delivery_copy FROM offers WHERE tenant=NEW.tenant AND sku=NEW.sku;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_copy BEFORE INSERT ON checkouts FOR EACH ROW EXECUTE FUNCTION capture_delivery_copy();
CREATE TRIGGER purchase_copy BEFORE INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION capture_delivery_copy();
CREATE INDEX checkout_history ON checkouts(tenant,buyer,created_at DESC,request_id DESC);
CREATE INDEX card_exchange_history ON stock_cards(tenant,original_order_id) WHERE original_order_id IS NOT NULL;
ALTER TABLE accounts ADD COLUMN notice_hours integer NOT NULL DEFAULT 24 CHECK(notice_hours IN (0,24,72,168));
GRANT UPDATE(notice_hours) ON accounts TO accthub_runtime;
