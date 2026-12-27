-- 配置只追加。已预留订单与已付款订单持有各自的版本，调价、缩期及下架不改写历史权益。
CREATE TABLE asset_rules (
 tenant uuid NOT NULL, sku uuid NOT NULL, revision integer NOT NULL CHECK(revision>0),
 actor uuid NOT NULL, changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 days integer NOT NULL CHECK(days BETWEEN 0 AND 3650),
 devices integer NOT NULL CHECK(devices BETWEEN 0 AND 100),
 guide text NOT NULL CHECK(length(guide)<=2000),
 filename text, digest text, downloads integer NOT NULL CHECK(downloads BETWEEN 0 AND 1000),
 download_days integer NOT NULL CHECK(download_days BETWEEN 0 AND 3650),
 updates boolean NOT NULL,
 PRIMARY KEY(tenant,sku,revision),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 CHECK((filename IS NULL AND digest IS NULL AND downloads=0 AND download_days=0 AND NOT updates)
 OR (filename IS NOT NULL AND length(filename) BETWEEN 1 AND 120 AND digest IS NOT NULL
 AND digest ~ '^[a-f0-9]{64}$' AND downloads>0))
);
CREATE TABLE asset_favorites (
 tenant uuid NOT NULL,buyer uuid NOT NULL,sku uuid NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,sku), FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE TABLE asset_renewals (
 tenant uuid NOT NULL, order_id uuid NOT NULL, source uuid NOT NULL CHECK(order_id<>source),
 PRIMARY KEY(tenant,order_id), FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
 FOREIGN KEY(tenant,source) REFERENCES purchases(tenant,id)
);
CREATE INDEX asset_history ON asset_renewals(tenant,source);
CREATE TABLE asset_devices (
 tenant uuid NOT NULL, order_id uuid NOT NULL, fingerprint text NOT NULL CHECK(fingerprint ~ '^[0-9a-f]{64}$'),
 label text NOT NULL CHECK(length(label) BETWEEN 1 AND 64),
 activated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,order_id,fingerprint), FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
CREATE TABLE asset_downloads (
 tenant uuid NOT NULL, order_id uuid NOT NULL, request_id uuid NOT NULL, revision integer NOT NULL,
 started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,order_id,request_id), FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
DO $$
DECLARE entry text;
BEGIN
 FOREACH entry IN ARRAY ARRAY['asset_rules','asset_favorites','asset_renewals','asset_devices','asset_downloads'] LOOP
   EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',entry);
   EXECUTE format($policy$CREATE POLICY tenant_scope ON %I FOR ALL TO accthub_runtime
    USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
    WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text))$policy$,entry);
 END LOOP;
END $$;
GRANT SELECT,INSERT ON asset_rules,asset_favorites,asset_renewals,asset_devices,asset_downloads TO accthub_runtime;
GRANT DELETE ON asset_favorites,asset_devices TO accthub_runtime;

ALTER TABLE checkouts ADD COLUMN asset_revision integer, ADD COLUMN seat_days integer,
 ADD FOREIGN KEY(tenant,sku,asset_revision) REFERENCES asset_rules(tenant,sku,revision);
ALTER TABLE purchases ADD COLUMN asset_revision integer, ADD COLUMN seat_days integer,
 ADD FOREIGN KEY(tenant,sku,asset_revision) REFERENCES asset_rules(tenant,sku,revision);
CREATE FUNCTION snapshot_assets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   SELECT asset_revision,seat_days INTO NEW.asset_revision,NEW.seat_days FROM checkouts
    WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id AND sku=NEW.sku AND state='pending';
   IF FOUND THEN RETURN NEW; END IF;
 END IF;
 SELECT max(revision) INTO NEW.asset_revision FROM asset_rules WHERE tenant=NEW.tenant AND sku=NEW.sku;
 SELECT service_days INTO NEW.seat_days FROM offers WHERE tenant=NEW.tenant AND sku=NEW.sku;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_assets BEFORE INSERT ON checkouts FOR EACH ROW EXECUTE FUNCTION snapshot_assets();
CREATE TRIGGER purchase_assets BEFORE INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION snapshot_assets();

-- 卡密席位领取后仍由原有提醒和隔离逻辑管理。
CREATE OR REPLACE FUNCTION record_seat_term() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 INSERT INTO seat_terms(tenant,order_id,service_days,expires_at)
 SELECT NEW.tenant,NEW.id,coalesce(NEW.seat_days,service_days),
 NEW.finished_at+coalesce(NEW.seat_days,service_days)*interval '24 hours'
 FROM offers WHERE tenant=NEW.tenant AND sku=NEW.sku AND coalesce(NEW.seat_days,service_days)>0 FOR SHARE;
 RETURN NEW;
END $$;

-- 原授权和各笔有效续费按领取时间串联。冲正时从有效事实重算，避免跨越过期空档多送服务日。
CREATE FUNCTION apply_asset_term() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 target uuid;
 anchor_id uuid;
 term integer;
 deadline timestamptz;
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   target:=NEW.id;
   SELECT days INTO term FROM asset_rules WHERE tenant=NEW.tenant AND sku=NEW.sku AND revision=NEW.asset_revision;
   IF coalesce(term,0)=0 THEN RETURN NEW; END IF;
 ELSE
   target:=NEW.order_id;
 END IF;
 SELECT source INTO anchor_id FROM asset_renewals WHERE tenant=NEW.tenant AND order_id=target;
 IF NOT FOUND THEN
   IF TG_TABLE_NAME='purchases' THEN
     INSERT INTO seat_terms(tenant,order_id,service_days,expires_at)
      VALUES(NEW.tenant,target,term,NEW.finished_at+term*interval '24 hours');
   END IF;
   RETURN NEW;
 END IF;
 PERFORM 1 FROM seat_terms WHERE tenant=NEW.tenant AND order_id=anchor_id FOR UPDATE;
 IF NOT FOUND THEN RAISE EXCEPTION '缺少订阅原单'; END IF;
 WITH valid AS (
   SELECT p.finished_at,p.id,r.days FROM purchases p JOIN asset_rules r
     ON r.tenant=p.tenant AND r.sku=p.sku AND r.revision=p.asset_revision
   WHERE p.tenant=NEW.tenant AND p.state='claimed'
    AND (p.id=anchor_id OR p.id IN (SELECT order_id FROM asset_renewals WHERE tenant=NEW.tenant AND source=anchor_id))
    AND NOT EXISTS(SELECT FROM order_reversals x WHERE x.tenant=p.tenant AND x.order_id=p.id)
 ), remaining AS (
   SELECT finished_at,sum(days) OVER(ORDER BY finished_at DESC,id DESC) AS days FROM valid
 )
 SELECT max(finished_at+days*interval '24 hours') INTO deadline FROM remaining;
 UPDATE seat_terms SET expires_at=deadline,notified_at=NULL
 WHERE tenant=NEW.tenant AND order_id=anchor_id AND deadline IS NOT NULL AND expires_at<>deadline;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION apply_asset_term() FROM PUBLIC;
CREATE TRIGGER license_term AFTER INSERT OR UPDATE OF state ON purchases
 FOR EACH ROW WHEN(NEW.state='claimed' AND NEW.kind='license' AND NEW.asset_revision IS NOT NULL)
 EXECUTE FUNCTION apply_asset_term();
CREATE TRIGGER reverse_renewal AFTER INSERT ON order_reversals FOR EACH ROW EXECUTE FUNCTION apply_asset_term();


-- 已付款的续费只延长原授权，先处理这些单据才能撤销原授权。
CREATE FUNCTION protect_subscription() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF EXISTS(SELECT FROM asset_renewals n JOIN purchases p ON p.tenant=n.tenant AND p.id=n.order_id
   WHERE n.tenant=NEW.tenant AND n.source=NEW.order_id AND p.state<>'refunded'
     AND NOT EXISTS(SELECT FROM order_reversals r WHERE r.tenant=n.tenant AND r.order_id=n.order_id))
 THEN RAISE EXCEPTION '请先处理关联续费订单' USING ERRCODE='23514',CONSTRAINT='renewal_active'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER protect_renewals BEFORE INSERT ON order_reversals FOR EACH ROW EXECUTE FUNCTION protect_subscription();
