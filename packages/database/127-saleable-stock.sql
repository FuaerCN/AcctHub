-- 销售配额不是自有存货。跨店查询只返回可售上限，不暴露供货方明细。
CREATE FUNCTION saleable_stock(shop uuid, product uuid) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 item offers%ROWTYPE;
 a supply_agreements%ROWTYPE;
 c consignment_offers%ROWTYPE;
 remaining integer;
 held integer;
 level integer:=0;
BEGIN
 IF coalesce(current_setting('accthub.tenant',true),'') NOT IN ('system',shop::text) THEN RETURN 0; END IF;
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
REVOKE EXECUTE ON FUNCTION saleable_stock(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION saleable_stock(uuid,uuid) TO accthub_runtime;

CREATE FUNCTION owned_stock(shop uuid) RETURNS numeric LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(sum(o.available::numeric*o.cost),0) FROM offers o WHERE o.tenant=shop
 AND current_setting('accthub.tenant',true) IN ('system',shop::text)
 AND NOT EXISTS(SELECT FROM supply_agreements a WHERE a.retailer=shop AND a.sku=o.sku)
 AND NOT EXISTS(SELECT FROM consignment_offers c WHERE c.tenant=shop AND c.sku=o.sku)
$$;
REVOKE EXECUTE ON FUNCTION owned_stock(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION owned_stock(uuid) TO accthub_runtime;
