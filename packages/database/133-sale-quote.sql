-- 会员价、店券和赠金影响服务费，收款判定与成交使用同一基数。
DROP FUNCTION collection_target(uuid,uuid);
DROP FUNCTION standby_needed(uuid,uuid);
CREATE OR REPLACE FUNCTION standby_needed(shop uuid,product uuid,amount bigint) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(w.cents,0)<coalesce(a.cents,c.cents,0)+CASE WHEN r.fixed IS NULL THEN 0 ELSE least(amount,r.cap,r.fixed+round(amount::numeric*r.bps/10000)::bigint) END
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
CREATE OR REPLACE FUNCTION collection_target(shop uuid,product uuid,amount bigint) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN r.merchant IS NOT NULL AND (NOT r.standby OR standby_needed(shop,product,amount)) THEN jsonb_build_object('standby',r.standby,'id',t.tenant,'name',coalesce(nullif(t.brand,''),t.slug)) END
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
     NEW.collection_merchant:=r.merchant;
     NEW.collection_revision:=r.revision;
     RETURN NEW;
   END IF;
 ELSIF r.merchant IS NULL THEN RETURN NEW;
 END IF;
 RAISE EXCEPTION '收款主体变化或需外部支付' USING ERRCODE='23514',CONSTRAINT='collector_changed';
END $$;

REVOKE ALL ON FUNCTION standby_needed(uuid,uuid,bigint),collection_target(uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION collection_target(uuid,uuid,bigint) TO accthub_runtime;

CREATE OR REPLACE FUNCTION saleable_stock(shop uuid, product uuid) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 item offers%ROWTYPE;
 a supply_agreements%ROWTYPE;
 c consignment_offers%ROWTYPE;
 remaining integer;
 held integer;
 level integer:=0;
BEGIN
 IF coalesce(current_setting('accthub.tenant',true),'') NOT IN ('system',shop::text) AND (coalesce(current_setting('accthub.tenant',true),'')<>'' OR NOT pg_has_role(session_user,(SELECT relowner FROM pg_class WHERE oid='offers'::regclass),'USAGE')) THEN RETURN 0; END IF;
 SELECT * INTO item FROM offers WHERE tenant=shop AND sku=product AND published AND NOT restricted AND price>=cost;
 IF NOT FOUND THEN RETURN 0; END IF;
 remaining:=item.available;
 SELECT * INTO c FROM consignment_offers WHERE tenant=shop AND sku=product;
 IF FOUND THEN
   IF c.cents<>item.cost OR NOT item.instant THEN RETURN 0; END IF;
   SELECT (SELECT count(*) FROM checkouts WHERE tenant=shop AND sku=product AND state='pending')+
    (SELECT count(*) FROM consignment_orders x JOIN purchases p ON p.tenant=x.tenant AND p.id=x.order_id
     WHERE x.tenant=shop AND x.sku=product AND p.state<>'refunded') INTO held;
   SELECT * INTO item FROM offers o WHERE o.tenant=c.parent AND o.sku=c.source AND o.published AND NOT o.restricted
    AND o.kind='license' AND resale_price(o.tenant,c.agent,o.price,o.cost)=c.cents;
   IF NOT FOUND OR EXISTS(SELECT FROM tenants WHERE tenant=c.parent AND paused) THEN RETURN 0; END IF;
   RETURN greatest(0,least(remaining,c.max_units-held,item.available));
 END IF;
 LOOP
   SELECT * INTO a FROM supply_agreements WHERE retailer=item.tenant AND sku=item.sku;
   IF NOT FOUND THEN RETURN remaining; END IF;
   IF a.state<>'active' OR a.expires<=statement_timestamp() OR a.depth<level OR a.cents<>item.cost
    OR item.kind<>'license' OR NOT item.instant OR item.warranty_days<a.warranty OR item.variant<>a.variant
    THEN RETURN 0; END IF;
   SELECT * INTO item FROM offers o WHERE o.tenant=a.supplier AND o.sku=a.source
    AND o.kind='license' AND o.instant AND o.published AND NOT o.restricted
    AND o.variant=a.variant AND o.warranty_days>=a.warranty AND o.cost<=a.cents;
   IF NOT FOUND OR EXISTS(SELECT FROM tenants WHERE tenant=a.supplier AND paused)
    OR EXISTS(SELECT FROM asset_rules WHERE tenant=a.supplier AND sku=a.source)
    OR EXISTS(SELECT FROM consignment_offers WHERE tenant=a.supplier AND sku=a.source) THEN RETURN 0; END IF;
   remaining:=least(remaining,item.available,a.units-a.used);
   level:=level+1;
 END LOOP;
END $$;
