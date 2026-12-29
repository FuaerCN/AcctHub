-- 匿名访问只用于统计，独立于身份、返佣、优惠和资金。按商品首触归因，订单重放不更改来源。
CREATE TABLE product_visits (
 tenant uuid NOT NULL, visit uuid NOT NULL, sku uuid NOT NULL,
 source text NOT NULL CHECK(source IN ('direct','search','social','referral','campaign')),
 first_seen timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,visit,sku), FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE INDEX visits_since ON product_visits(first_seen,tenant);
CREATE INDEX visits_shop ON product_visits(tenant,first_seen);
CREATE TABLE visit_starts (
 tenant uuid NOT NULL, visit uuid NOT NULL, sku uuid NOT NULL,
 buyer uuid NOT NULL, request_id uuid NOT NULL,
 PRIMARY KEY(tenant,buyer,request_id),
 FOREIGN KEY(tenant,visit,sku) REFERENCES product_visits ON DELETE CASCADE
);
CREATE INDEX starts_visit ON visit_starts(tenant,visit,sku);
ALTER TABLE product_visits ENABLE ROW LEVEL SECURITY;
ALTER TABLE visit_starts ENABLE ROW LEVEL SECURITY;
CREATE POLICY visit_scope ON product_visits TO accthub_runtime USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY start_scope ON visit_starts TO accthub_runtime USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON product_visits,visit_starts TO accthub_runtime;
GRANT DELETE ON product_visits TO accthub_runtime;
CREATE FUNCTION attribute_start() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE visitor uuid:=nullif(current_setting('accthub.visit',true),'')::uuid;
BEGIN
 IF visitor IS NULL THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='purchases' THEN
   IF EXISTS(SELECT FROM checkouts WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id) THEN RETURN NEW; END IF;
 END IF;
 INSERT INTO visit_starts(tenant,visit,sku,buyer,request_id)
 SELECT tenant,visit,sku,NEW.buyer,NEW.request_id FROM product_visits
 WHERE tenant=NEW.tenant AND sku=NEW.sku AND visit=visitor AND first_seen>=clock_timestamp()-interval '30 minutes'
 ON CONFLICT DO NOTHING;
 RETURN NEW;
END $$;
CREATE TRIGGER attribute_checkout AFTER INSERT ON checkouts FOR EACH ROW EXECUTE FUNCTION attribute_start();
CREATE TRIGGER attribute_direct AFTER INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION attribute_start();
