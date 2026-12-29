-- 单件每层按付款账户合并资金占用。仅首层可由消费者确认切换代收。
CREATE FUNCTION supply_capacity(shop uuid, product uuid,funded boolean) RETURNS integer
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 item offers%ROWTYPE;
 a supply_agreements%ROWTYPE;
 c consignment_offers%ROWTYPE;
 remaining integer;
 held integer;
 level integer:=0;
 book uuid; owner_id uuid; key text; capacity bigint; needed numeric;
 commitments jsonb:='{}'::jsonb;
 standby boolean;
BEGIN
 IF coalesce(current_setting('accthub.tenant',true),'') NOT IN ('system',shop::text) AND (coalesce(current_setting('accthub.tenant',true),'')<>'' OR NOT pg_has_role(session_user,(SELECT relowner FROM pg_class WHERE oid='offers'::regclass),'USAGE')) THEN RETURN 0; END IF;
 SELECT * INTO item FROM offers WHERE tenant=shop AND sku=product AND published AND NOT restricted AND price>=cost;
 IF NOT FOUND THEN RETURN 0; END IF;
 remaining:=item.available;
 SELECT r.standby AND r.merchant IS NOT NULL INTO standby FROM collection_rules r
 WHERE r.branch=shop AND NOT r.inherit AND (r.sku IS NULL OR r.sku=product) ORDER BY r.sku NULLS LAST LIMIT 1;
 SELECT * INTO c FROM consignment_offers WHERE tenant=shop AND sku=product;
 IF FOUND THEN
   IF c.cents<>item.cost OR NOT item.instant THEN RETURN 0; END IF;
   SELECT (SELECT count(*) FROM checkouts WHERE tenant=shop AND sku=product AND state='pending')+
    (SELECT count(*) FROM consignment_orders x JOIN purchases p ON p.tenant=x.tenant AND p.id=x.order_id
     WHERE x.tenant=shop AND x.sku=product AND p.state<>'refunded') INTO held;
   SELECT * INTO item FROM offers o WHERE o.tenant=c.parent AND o.sku=c.source AND o.published AND NOT o.restricted
    AND o.kind='license' AND resale_price(o.tenant,c.agent,o.price,o.cost)=c.cents;
   IF NOT FOUND OR EXISTS(SELECT FROM tenants WHERE tenant=c.parent AND paused) THEN RETURN 0; END IF;
   IF funded AND standby IS NOT TRUE AND c.cents>0 THEN
     SELECT cents INTO capacity FROM ledger_balances WHERE tenant=c.parent::text AND account='wallet:'||c.agent;
     remaining:=least(remaining,coalesce(capacity,0)/c.cents);
   END IF;
   RETURN greatest(0,least(remaining,c.max_units-held,item.available));
 END IF;
 LOOP
   SELECT * INTO a FROM supply_agreements WHERE retailer=item.tenant AND sku=item.sku;
   IF NOT FOUND THEN RETURN remaining; END IF;
   IF a.state<>'active' OR a.expires<=statement_timestamp() OR a.depth<level OR a.cents<>item.cost
    OR item.kind<>'license' OR NOT item.instant OR item.warranty_days<a.warranty OR item.variant<>a.variant
    THEN RETURN 0; END IF;
   SELECT b.parent,b.agent INTO book,owner_id FROM branches b WHERE b.branch=item.tenant;
   IF NOT FOUND THEN book:=item.tenant;owner_id:=a.recipient; END IF;
   IF NOT EXISTS(SELECT FROM accounts w WHERE w.tenant=book AND w.buyer=owner_id AND NOT w.suspended
     AND w.role=CASE WHEN book=item.tenant THEN 'admin' ELSE 'agent' END) THEN RETURN 0; END IF;
   IF funded AND (level>0 OR standby IS NOT TRUE) AND a.cents>0 THEN
     key:=book||':'||owner_id;
     needed:=coalesce((commitments->>key)::numeric,0)+a.cents;
     commitments:=commitments||jsonb_build_object(key,needed);
     SELECT cents INTO capacity FROM ledger_balances WHERE tenant=book::text AND account='wallet:'||owner_id;
     remaining:=least(remaining,div(coalesce(capacity,0),needed));
     IF remaining<=0 THEN RETURN 0; END IF;
   END IF;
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

REVOKE ALL ON FUNCTION supply_capacity(uuid,uuid,boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION supply_capacity(uuid,uuid,boolean) TO accthub_runtime;
CREATE OR REPLACE FUNCTION saleable_stock(shop uuid, product uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT supply_capacity(shop,product,true)
$$;
