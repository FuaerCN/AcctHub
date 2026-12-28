-- 一级代销在未收款时只锁库存，预收对方科目不可提现。领取须有已核销的分店渠道单。
ALTER TABLE purchases ADD COLUMN from_collection boolean NOT NULL DEFAULT false,
 ADD CHECK(NOT from_collection OR (channel='reseller' AND promo_cents=0 AND kind='license'));

CREATE VIEW resale_offsets WITH (security_barrier=true) AS
 SELECT v.book AS tenant, 'collection:'||e.tag||':'||p.id AS event,
 CASE WHEN e.reversed THEN v.credit ELSE v.debit END AS debit,
 CASE WHEN e.reversed THEN v.debit ELSE v.credit END AS credit,p.price AS cents
 FROM purchases p JOIN checkouts h ON h.supply_order=p.id AND h.collector=p.tenant AND h.withheld
 JOIN branches b ON b.parent=p.tenant AND b.agent=p.buyer AND b.branch=h.tenant
 CROSS JOIN LATERAL (
  SELECT 'resale' AS tag,false AS reversed
  UNION ALL SELECT 'resale_return',true FROM order_reversals r WHERE r.tenant=p.tenant AND r.order_id=p.id
 ) e CROSS JOIN LATERAL (VALUES
  (p.tenant,'due_to:'||h.tenant,'collection_pending:'||p.id),
  (h.tenant,'inventory','due_from:'||p.tenant)
 ) v(book,debit,credit)
 WHERE p.from_collection AND p.state='claimed' AND (current_setting('accthub.tenant',true) IN ('system',v.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='purchases'::regclass),'USAGE'));
GRANT SELECT ON resale_offsets TO accthub_runtime;

CREATE FUNCTION settle_resale_offset() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE sale uuid; tag text; count_entries int;
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   sale:=NEW.id; tag:='resale';
   IF NOT EXISTS(SELECT FROM checkouts h JOIN checkout_payments x
     ON (x.tenant,x.buyer,x.checkout_id)=(h.tenant,h.buyer,h.request_id)
     WHERE h.supply_order=sale AND h.collector=NEW.tenant AND h.withheld
      AND h.state='paid' AND h.cost=NEW.price AND x.state='applied' AND x.cents=h.price) THEN
     RAISE EXCEPTION '未核销代收凭据' USING ERRCODE='23514',CONSTRAINT='collector_changed';
   END IF;
 ELSE
   sale:=NEW.order_id; tag:='resale_return';
   IF NOT EXISTS(SELECT FROM purchases WHERE tenant=NEW.tenant AND id=sale AND from_collection) THEN RETURN NEW; END IF;
 END IF;
 INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
 SELECT tenant,event,debit,credit,cents FROM resale_offsets WHERE event='collection:'||tag||':'||sale ORDER BY tenant;
 GET DIAGNOSTICS count_entries = ROW_COUNT;
 IF count_entries<>2 THEN RAISE EXCEPTION '缺少代销抵扣凭证'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION settle_resale_offset() FROM PUBLIC;
CREATE TRIGGER resale_delivered AFTER UPDATE OF state ON purchases FOR EACH ROW
 WHEN(NEW.from_collection AND OLD.state='reserved' AND NEW.state='claimed') EXECUTE FUNCTION settle_resale_offset();
CREATE TRIGGER resale_reversed AFTER INSERT ON order_reversals FOR EACH ROW EXECUTE FUNCTION settle_resale_offset();

CREATE OR REPLACE FUNCTION standby_needed(shop uuid,product uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(w.cents,0)<coalesce(a.cents,c.cents,0)+CASE WHEN r.fixed IS NULL THEN 0 ELSE least(o.price,r.cap,r.fixed+round(o.price::numeric*r.bps/10000)::bigint) END
 FROM branches b JOIN offers o ON o.tenant=b.branch AND o.sku=product
 LEFT JOIN supply_agreements a ON a.retailer=b.branch AND a.sku=o.sku
 LEFT JOIN consignment_offers c ON c.tenant=shop AND c.sku=product
 LEFT JOIN ledger_balances w ON w.tenant=b.parent::text AND w.account='wallet:'||b.agent
 LEFT JOIN LATERAL (
 SELECT * FROM shop_fee_rules f WHERE f.tenant=b.parent AND f.enabled
 AND (f.branch IS NULL OR f.branch=shop) AND (f.sku IS NULL OR f.sku=product)
 AND (f.plan IS NULL OR f.plan=(SELECT plan FROM shop_plans WHERE branch=shop AND tenant=b.parent))
 ORDER BY (f.sku IS NOT NULL) DESC,(f.branch IS NOT NULL) DESC,(f.plan IS NOT NULL) DESC LIMIT 1
 ) r ON true
 WHERE b.branch=shop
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
 IF r.standby AND standby_needed(NEW.tenant,NEW.sku) IS NOT TRUE THEN r.merchant:=NULL; END IF;
 IF TG_TABLE_NAME='checkouts' THEN
   IF NEW.collector IS NOT DISTINCT FROM (CASE WHEN r.merchant IS NOT NULL THEN r.tenant ELSE NULL::uuid END) THEN
     IF NEW.withheld IS DISTINCT FROM (r.merchant IS NOT NULL AND r.standby) THEN
       RAISE EXCEPTION '需要重新确认收款方式' USING ERRCODE='23514',CONSTRAINT='collector_changed';
     END IF;
     IF NEW.withheld AND NEW.promo_cents<>0 THEN RAISE EXCEPTION '代收不得混用赠金'; END IF;
     NEW.collector_name:=(SELECT coalesce(nullif(brand,''),slug) FROM tenants WHERE tenant=NEW.collector);
     NEW.collection_merchant:=r.merchant;
     NEW.collection_revision:=r.revision;
     RETURN NEW;
   END IF;
 ELSIF r.merchant IS NULL THEN RETURN NEW;
 END IF;
 RAISE EXCEPTION '收款主体变化或需外部支付' USING ERRCODE='23514',CONSTRAINT='collector_changed';
END $$;

CREATE OR REPLACE FUNCTION hold_shop_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE owner branches%ROWTYPE; r shop_fee_rules%ROWTYPE; fee bigint; base bigint; ref uuid; net boolean:=false;
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   IF NEW.channel<>'store' THEN RETURN NEW; END IF;
   IF EXISTS(SELECT FROM checkouts WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id) THEN RETURN NEW; END IF;
 END IF;
 IF TG_TABLE_NAME='checkouts' THEN net:=NEW.withheld; END IF;
 SELECT * INTO owner FROM branches WHERE branch=NEW.tenant;
 IF NOT FOUND THEN RETURN NEW; END IF;
 SELECT f.* INTO r FROM shop_fee_rules f
 WHERE f.tenant=owner.parent AND f.enabled AND (f.branch IS NULL OR f.branch=NEW.tenant)
 AND (f.sku IS NULL OR f.sku=NEW.sku)
 AND (f.plan IS NULL OR f.plan=(SELECT plan FROM shop_plans WHERE branch=NEW.tenant AND tenant=owner.parent))
 ORDER BY (f.sku IS NOT NULL) DESC,(f.branch IS NOT NULL) DESC,(f.plan IS NOT NULL) DESC LIMIT 1;
 IF NOT FOUND THEN RETURN NEW; END IF;
 base:=NEW.price-NEW.promo_cents;
 fee:=least(base,r.cap,r.fixed+round(base::numeric*r.bps/10000)::bigint);
 IF net AND fee+coalesce((SELECT cents FROM supply_agreements WHERE retailer=NEW.tenant AND sku=NEW.sku),(SELECT cents FROM consignment_offers WHERE tenant=NEW.tenant AND sku=NEW.sku),0)>base THEN
   RAISE EXCEPTION '实付不足以覆盖供货与服务费' USING ERRCODE='23514',CONSTRAINT='collector_changed';
 END IF;
 INSERT INTO shop_fees(withheld,tenant,agent,branch,sku,buyer,request_id,basis,cents,rule,state)
 VALUES(net,owner.parent,owner.agent,NEW.tenant,NEW.sku,NEW.buyer,NEW.request_id,base,fee,to_jsonb(r)-'actor','held')
 RETURNING id INTO ref;
 IF fee>0 AND NOT net THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(owner.parent,'fee_hold:'||ref,'wallet:'||owner.agent,'fee_pending:'||owner.agent,fee);
 END IF;
 RETURN NEW;
END $$;
