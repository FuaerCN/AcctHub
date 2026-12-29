-- 代收商户组绑定店铺、收款方和渠道，支付与退款均引用原交易快照。
ALTER TABLE collection_rules ADD COLUMN providers text[] NOT NULL DEFAULT '{alipay}' CHECK(cardinality(providers)>0 AND providers <@ ARRAY['alipay','epay']);
GRANT UPDATE(providers) ON collection_rules TO accthub_runtime;
ALTER TABLE checkouts ADD COLUMN collection_providers text[] NOT NULL DEFAULT '{}';
ALTER TABLE collection_events ADD COLUMN provider text NOT NULL DEFAULT 'alipay' CHECK(provider IN ('alipay','epay'));
CREATE OR REPLACE FUNCTION collection_target(shop uuid,product uuid,amount bigint) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN r.merchant IS NOT NULL AND (NOT r.standby OR standby_needed(shop,product,amount)) THEN jsonb_build_object('providers',r.providers,'standby',r.standby,'id',t.tenant,'name',coalesce(nullif(t.brand,''),t.slug)) END
 FROM collection_rules r JOIN tenants t ON t.tenant=r.tenant
 WHERE r.branch=shop AND NOT r.inherit AND (r.sku IS NULL OR r.sku=product) AND current_setting('accthub.tenant',true) IN ('system',shop::text)
 ORDER BY r.sku NULLS LAST LIMIT 1
$$;

CREATE OR REPLACE FUNCTION freeze_collector() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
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
   IF NEW.supply_order IS NOT NULL THEN
     IF NOT EXISTS(SELECT FROM purchases p WHERE p.id=NEW.supply_order AND p.from_collection=NEW.withheld
      AND p.price=NEW.cost AND p.state='reserved') OR NEW.price<NEW.cost THEN
       RAISE EXCEPTION '采购抵扣不匹配' USING ERRCODE='23514',CONSTRAINT='collector_changed';
     END IF;
     IF r.standby AND NOT NEW.withheld THEN r.merchant:=NULL; END IF;
   END IF;
 END IF;
 IF r.standby AND standby_needed(NEW.tenant,NEW.sku,NEW.price-NEW.promo_cents) IS NOT TRUE THEN r.merchant:=NULL; END IF;
 IF TG_TABLE_NAME='checkouts' THEN
   IF NEW.collector IS NOT DISTINCT FROM (CASE WHEN r.merchant IS NOT NULL THEN r.tenant ELSE NULL::uuid END) THEN
     IF NEW.withheld IS DISTINCT FROM (r.merchant IS NOT NULL AND r.standby) THEN
       RAISE EXCEPTION '需要重新确认收款方式' USING ERRCODE='23514',CONSTRAINT='collector_changed';
     END IF;
     IF NEW.withheld AND NEW.promo_cents<>0 THEN RAISE EXCEPTION '代收不得混用赠金'; END IF;
     NEW.collector_name:=(SELECT coalesce(nullif(brand,''),slug) FROM tenants WHERE tenant=NEW.collector);
     NEW.collection_merchant:=r.merchant;NEW.collection_providers:=coalesce(r.providers,'{}');
     NEW.collection_revision:=r.revision;
     RETURN NEW;
   END IF;
 ELSIF r.merchant IS NULL THEN RETURN NEW;
 END IF;
 RAISE EXCEPTION '收款主体变化或需外部支付' USING ERRCODE='23514',CONSTRAINT='collector_changed';
END $$;

CREATE OR REPLACE VIEW collection_ledger WITH(security_invoker=true) AS
 SELECT v.book AS tenant,'collection:'||e.id AS event,
 CASE WHEN kind='paid' THEN v.debit ELSE v.credit END debit,CASE WHEN kind='paid' THEN v.credit ELSE v.debit END credit,e.cents
 FROM collection_events e CROSS JOIN LATERAL (VALUES
  (e.tenant,e.provider||'_clearance','due_to:'||e.branch),
  (e.branch,'due_from:'||e.tenant,e.provider||'_clearance')
 ) v(book,debit,credit);
GRANT SELECT ON collection_ledger TO accthub_runtime;
CREATE OR REPLACE FUNCTION record_collection() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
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
 IF NOT (p.provider=ANY(c.collection_providers)) OR NOT EXISTS(SELECT FROM alipay_topups WHERE tenant=p.tenant AND buyer=p.buyer
   AND id=p.receipt_id AND request_id=p.request_id AND merchant=c.collection_merchant AND state='paid' AND p.provider='alipay' AND cents=p.cents UNION ALL SELECT FROM epay_topups WHERE tenant=p.tenant AND buyer=p.buyer AND id=p.receipt_id AND request_id=p.request_id AND merchant=c.collection_merchant AND state='paid' AND p.provider='epay' AND cents=p.cents AND channel=p.method) THEN
   RAISE EXCEPTION '代收凭据不匹配' USING ERRCODE='23514',CONSTRAINT='collector_changed';
 END IF;
 INSERT INTO collection_events(tenant,branch,payment,kind,reference,cents,provider)
 VALUES(c.collector,c.tenant,p.request_id,action,ref,amount,p.provider) RETURNING id INTO entry;
 INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
 SELECT tenant,event,debit,credit,cents FROM collection_ledger WHERE event='collection:'||entry ORDER BY tenant;
 RETURN NEW;
END $$;
DROP TRIGGER collect_returned ON channel_returns;
CREATE TRIGGER collect_returned AFTER UPDATE OF state ON channel_returns FOR EACH ROW
 WHEN(OLD.state<>'succeeded' AND NEW.state='succeeded' AND NEW.provider IN ('alipay','epay')) EXECUTE FUNCTION record_collection();
