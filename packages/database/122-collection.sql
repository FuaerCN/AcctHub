-- 单独签约的分店商户才可绑定平台收款。NULL 商户表示本店收款，商品规则覆盖店铺默认。
CREATE TABLE collection_rules (
 tenant uuid NOT NULL,branch uuid NOT NULL REFERENCES branches(branch),sku uuid,
 actor uuid NOT NULL,merchant text CHECK(length(merchant) BETWEEN 1 AND 48),
 inherit boolean NOT NULL DEFAULT false CHECK(NOT inherit OR sku IS NOT NULL),revision integer NOT NULL CHECK(revision>0),
 UNIQUE NULLS NOT DISTINCT(branch,sku),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(branch,sku) REFERENCES offers(tenant,sku)
);
ALTER TABLE collection_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY collection_owner ON collection_rules FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text AND
 EXISTS(SELECT FROM branches b WHERE b.branch=collection_rules.branch AND b.parent=collection_rules.tenant));
GRANT SELECT,INSERT,UPDATE(merchant,actor,revision,inherit) ON collection_rules TO accthub_runtime;
ALTER TABLE checkouts ADD COLUMN collector uuid,ADD COLUMN collector_name text, ADD COLUMN collection_merchant text,
 ADD COLUMN collection_revision integer, ADD CHECK((collector IS NULL)=(collection_merchant IS NULL));
CREATE FUNCTION collection_target(shop uuid,product uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN r.merchant IS NOT NULL THEN jsonb_build_object('id',t.tenant,'name',coalesce(nullif(t.brand,''),t.slug)) END
 FROM collection_rules r JOIN tenants t ON t.tenant=r.tenant
 WHERE r.branch=shop AND NOT r.inherit AND (r.sku IS NULL OR r.sku=product) AND current_setting('accthub.tenant',true) IN ('system',shop::text)
 ORDER BY r.sku NULLS LAST LIMIT 1
$$;
REVOKE EXECUTE ON FUNCTION collection_target(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION collection_target(uuid,uuid) TO accthub_runtime;
CREATE FUNCTION freeze_collector() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE r collection_rules%ROWTYPE;
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   IF NEW.channel<>'store' THEN RETURN NEW; END IF;
   IF EXISTS(SELECT FROM checkouts WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id) THEN RETURN NEW; END IF;
 END IF;
 SELECT * INTO r FROM collection_rules WHERE branch=NEW.tenant AND NOT inherit AND (sku=NEW.sku OR sku IS NULL)
 ORDER BY sku NULLS LAST LIMIT 1 FOR SHARE;
 IF TG_TABLE_NAME='checkouts' THEN
   IF NEW.collector IS NOT DISTINCT FROM (CASE WHEN r.merchant IS NOT NULL THEN r.tenant ELSE NULL::uuid END) THEN
     NEW.collector_name:=(SELECT coalesce(nullif(brand,''),slug) FROM tenants WHERE tenant=NEW.collector);
     NEW.collection_merchant:=r.merchant;
     NEW.collection_revision:=r.revision;
     RETURN NEW;
   END IF;
 ELSIF r.merchant IS NULL THEN RETURN NEW;
 END IF;
 RAISE EXCEPTION '收款主体变化或需外部支付' USING ERRCODE='23514',CONSTRAINT='collector_changed';
END $$;
CREATE TRIGGER checkout_collector BEFORE INSERT ON checkouts FOR EACH ROW EXECUTE FUNCTION freeze_collector();
CREATE TRIGGER purchase_collector BEFORE INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION freeze_collector();
REVOKE EXECUTE ON FUNCTION freeze_collector() FROM PUBLIC;

-- 只对实际渠道收款登记跨店应收应付。已确认的整单和部分渠道退款分别按原凭据冲回。
CREATE TABLE collection_events(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant uuid NOT NULL,branch uuid NOT NULL,
 payment uuid NOT NULL REFERENCES checkout_payments(request_id),kind text NOT NULL CHECK(kind IN ('paid','returned','partial')),
 reference text NOT NULL,cents bigint NOT NULL CHECK(cents>0),UNIQUE(kind,reference),CHECK(branch<>tenant)
);
ALTER TABLE collection_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY collection_read ON collection_events FOR SELECT TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text,branch::text));
GRANT SELECT ON collection_events TO accthub_runtime;
CREATE VIEW collection_ledger WITH(security_invoker=true) AS
 SELECT v.book AS tenant,'collection:'||e.id AS event,
 CASE WHEN kind='paid' THEN v.debit ELSE v.credit END debit,CASE WHEN kind='paid' THEN v.credit ELSE v.debit END credit,e.cents
 FROM collection_events e CROSS JOIN LATERAL (VALUES
  (e.tenant,'alipay_clearance','due_to:'||e.branch),
  (e.branch,'due_from:'||e.tenant,'alipay_clearance')
 ) v(book,debit,credit);
GRANT SELECT ON collection_ledger TO accthub_runtime;
CREATE FUNCTION record_collection() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE p checkout_payments%ROWTYPE; c checkouts%ROWTYPE; action text; ref text; amount bigint; entry uuid;
BEGIN
 IF TG_TABLE_NAME='checkout_payments' THEN
   p:=NEW; action:='paid'; ref:=p.request_id; amount:=p.cents;
 ELSIF TG_TABLE_NAME='channel_returns' THEN
   SELECT * INTO p FROM checkout_payments WHERE tenant=NEW.tenant AND receipt_id=NEW.topup AND provider=NEW.provider;
   action:='returned'; ref:=NEW.request_no; amount:=NEW.cents;
 ELSE
   SELECT * INTO p FROM checkout_payments WHERE tenant=NEW.tenant AND request_id=NEW.payment;
   action:='partial'; ref:=NEW.id; amount:=NEW.channel;
 END IF;
 IF p.request_id IS NULL OR amount=0 THEN RETURN NEW; END IF;
 SELECT * INTO c FROM checkouts WHERE tenant=p.tenant AND buyer=p.buyer AND request_id=p.checkout_id;
 IF c.collector IS NULL THEN RETURN NEW; END IF;
 IF p.provider<>'alipay' OR NOT EXISTS(SELECT FROM alipay_topups WHERE tenant=p.tenant AND buyer=p.buyer
   AND id=p.receipt_id AND request_id=p.request_id AND merchant=c.collection_merchant AND state='paid') THEN
   RAISE EXCEPTION '代收凭据不匹配' USING ERRCODE='23514',CONSTRAINT='collector_changed';
 END IF;
 INSERT INTO collection_events(tenant,branch,payment,kind,reference,cents)
 VALUES(c.collector,c.tenant,p.request_id,action,ref,amount) RETURNING id INTO entry;
 INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
 SELECT tenant,event,debit,credit,cents FROM collection_ledger WHERE event='collection:'||entry ORDER BY tenant;
 RETURN NEW;
END $$;
CREATE TRIGGER collect_paid AFTER UPDATE OF state ON checkout_payments FOR EACH ROW
 WHEN(OLD.state='pending' AND NEW.state IN ('applied','unallocated')) EXECUTE FUNCTION record_collection();
CREATE TRIGGER collect_returned AFTER UPDATE OF state ON channel_returns FOR EACH ROW
 WHEN(OLD.state<>'succeeded' AND NEW.state='succeeded' AND NEW.provider='alipay') EXECUTE FUNCTION record_collection();
CREATE TRIGGER collect_partial AFTER UPDATE OF state ON partial_refunds FOR EACH ROW
 WHEN(OLD.state<>'succeeded' AND NEW.state='succeeded' AND NEW.channel>0) EXECUTE FUNCTION record_collection();
REVOKE EXECUTE ON FUNCTION record_collection() FROM PUBLIC;
ALTER TABLE portable_ledger DROP CONSTRAINT portable_ledger_event_check;
ALTER TABLE portable_ledger ADD CHECK(split_part(event,':',1) IN ('procure','wholesale','wholesale_cost','fee_hold','fee_earned','fee_released','fee_reversed','partnership','partial_fee','collection'));
