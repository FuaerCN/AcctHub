-- 独立收款优先。只有签约商户和可由成交款覆盖的费用才允许改用代收。
ALTER TABLE collection_rules ADD COLUMN standby boolean NOT NULL DEFAULT false,
 ADD CHECK (NOT standby OR merchant IS NOT NULL);
GRANT UPDATE(standby) ON collection_rules TO accthub_runtime;
ALTER TABLE checkouts ADD COLUMN withheld boolean NOT NULL DEFAULT false;
ALTER TABLE supply_steps ADD COLUMN withheld boolean NOT NULL DEFAULT false;
ALTER TABLE shop_fees ADD COLUMN withheld boolean NOT NULL DEFAULT false;

CREATE FUNCTION standby_needed(shop uuid,product uuid) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT coalesce(w.cents,0)<coalesce(a.cents,0)+CASE WHEN r.fixed IS NULL THEN 0 ELSE least(o.price,r.cap,r.fixed+round(o.price::numeric*r.bps/10000)::bigint) END
 FROM branches b JOIN offers o ON o.tenant=b.branch AND o.sku=product
 LEFT JOIN supply_agreements a ON a.retailer=b.branch AND a.sku=o.sku
 LEFT JOIN ledger_balances w ON w.tenant=b.parent::text AND w.account='wallet:'||b.agent
 LEFT JOIN LATERAL (
 SELECT * FROM shop_fee_rules f WHERE f.tenant=b.parent AND f.enabled
 AND (f.branch IS NULL OR f.branch=shop) AND (f.sku IS NULL OR f.sku=product)
 AND (f.plan IS NULL OR f.plan=(SELECT plan FROM shop_plans WHERE branch=shop AND tenant=b.parent))
 ORDER BY (f.sku IS NOT NULL) DESC,(f.branch IS NOT NULL) DESC,(f.plan IS NOT NULL) DESC LIMIT 1
 ) r ON true
 WHERE b.branch=shop AND NOT EXISTS(SELECT FROM consignment_offers WHERE tenant=shop AND sku=product)
$$;
REVOKE EXECUTE ON FUNCTION standby_needed(uuid,uuid) FROM PUBLIC;

CREATE OR REPLACE FUNCTION collection_target(shop uuid,product uuid) RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT CASE WHEN r.merchant IS NOT NULL AND (NOT r.standby OR standby_needed(shop,product)) THEN jsonb_build_object('standby',r.standby,'id',t.tenant,'name',coalesce(nullif(t.brand,''),t.slug)) END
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
 IF net AND fee+coalesce((SELECT cents FROM supply_agreements WHERE retailer=NEW.tenant AND sku=NEW.sku),0)>base THEN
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

CREATE OR REPLACE FUNCTION settle_shop_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE f shop_fees%ROWTYPE; dest text; req uuid; customer uuid;
BEGIN
 IF TG_TABLE_NAME='order_reversals' THEN
   SELECT buyer,request_id INTO customer,req FROM purchases WHERE tenant=NEW.tenant AND id=NEW.order_id;
   dest:='reversed';
 ELSE
   customer:=NEW.buyer; req:=NEW.request_id;
   dest:=CASE WHEN NEW.state='claimed' THEN 'earned' ELSE 'released' END;
 END IF;
 UPDATE shop_fees SET state=dest WHERE branch=NEW.tenant AND buyer=customer AND request_id=req
 AND state=CASE WHEN dest='reversed' THEN 'earned' ELSE 'held' END RETURNING * INTO f;
 IF FOUND AND f.cents>0 AND f.withheld THEN
   IF dest<>'released' THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
     SELECT tenant,event,debit,credit,cents FROM withheld_fees WHERE event='collection:'||dest||':'||f.id;
   END IF;
 ELSIF FOUND AND f.cents>0 THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(f.tenant,'fee_'||dest||':'||f.id,
    CASE WHEN dest='reversed' THEN 'fee_income' ELSE 'fee_pending:'||f.agent END,
    CASE WHEN dest='earned' THEN 'fee_income' ELSE 'wallet:'||f.agent END,f.cents);
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION return_partial_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE f shop_fees%ROWTYPE; amount bigint;
BEGIN
 SELECT s.* INTO f FROM purchases p JOIN shop_fees s ON (s.branch,s.buyer,s.request_id)=(p.tenant,p.buyer,p.request_id)
 WHERE p.tenant=NEW.tenant AND p.id=NEW.order_id AND s.state='earned' AND s.cents>0 FOR UPDATE OF s;
 IF NOT FOUND THEN RETURN NEW; END IF;
 SELECT div(f.cents::numeric*sum(cents),f.basis)-coalesce((SELECT sum(cents) FROM partial_fee_returns WHERE fee=f.id),0)
 INTO amount FROM partial_refunds WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state='succeeded';
 IF amount>0 THEN
   INSERT INTO partial_fee_returns VALUES(f.tenant,f.id,NEW.id,amount);
   IF f.withheld THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
     SELECT tenant,event,debit,credit,cents FROM withheld_fees WHERE event='collection:partial:'||NEW.id;
     RETURN NEW;
   END IF;
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(f.tenant,'partial_fee:'||NEW.id,'fee_income','wallet:'||f.agent,amount);
 END IF;
 RETURN NEW;
END $$;

CREATE OR REPLACE VIEW partial_ledger WITH(security_invoker=true) AS
 SELECT r.tenant,v.kind||':'||r.id AS event,v.debit,v.credit,v.cents
 FROM partial_refunds r JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id
 LEFT JOIN checkout_payments x ON x.tenant=r.tenant AND x.request_id=r.payment
 CROSS JOIN LATERAL (VALUES
 ('partial_hold','partial_reserve','partial_pending',r.cents,true),
 ('partial_release','partial_pending','partial_reserve',r.cents,r.state<>'pending'),
 ('partial_wallet','sales','wallet:'||p.buyer,r.cents-r.channel,r.state='succeeded'),
 ('partial_channel','sales',x.provider||'_refund_pending',r.channel,r.state='succeeded'),
 ('partial_paid',x.provider||'_refund_pending',x.provider||'_clearance',r.channel,r.state='succeeded')
 ) v(kind,debit,credit,cents,required) WHERE v.required AND v.cents>0
 UNION ALL SELECT s.tenant,'partial_fee:'||r.refund,'fee_income','wallet:'||s.agent,r.cents
 FROM partial_fee_returns r JOIN shop_fees s ON s.id=r.fee AND s.tenant=r.tenant WHERE NOT s.withheld;

-- 只在交付后抵扣服务费，退款按原账反向抵扣。分店及平台同时入账。
CREATE VIEW withheld_fees WITH (security_barrier=true) AS
 SELECT v.book AS tenant,'collection:'||e.tag AS event,
 CASE WHEN e.reverse THEN v.credit ELSE v.debit END AS debit,
 CASE WHEN e.reverse THEN v.debit ELSE v.credit END AS credit,e.cents
 FROM shop_fees f CROSS JOIN LATERAL (
  SELECT 'earned:'||f.id AS tag,f.cents,false AS reverse WHERE f.state IN ('earned','reversed')
  UNION ALL SELECT 'reversed:'||f.id,f.cents,true WHERE f.state='reversed'
  UNION ALL SELECT 'partial:'||p.refund,p.cents,true FROM partial_fee_returns p WHERE p.fee=f.id
 ) e CROSS JOIN LATERAL (VALUES
  (f.tenant,'due_to:'||f.branch,'fee_income'),
  (f.branch,'service_expense','due_from:'||f.tenant)
 ) v(book,debit,credit)
 WHERE f.withheld AND f.cents>0 AND (current_setting('accthub.tenant',true) IN ('system',v.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='shop_fees'::regclass),'USAGE'));
GRANT SELECT ON withheld_fees TO accthub_runtime;

CREATE OR REPLACE FUNCTION hold_partnership() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 a supply_agreements%ROWTYPE;
 item offers%ROWTYPE;
 shop uuid:=NEW.tenant; product uuid:=NEW.sku; expected bigint:=NEW.cost;
 visited uuid[]:=ARRAY[NEW.tenant]; level int:=0;
 book uuid; owner_id uuid; ref uuid; net boolean:=false;
BEGIN
 IF TG_TABLE_NAME='purchases' AND EXISTS(
   SELECT FROM checkouts h WHERE h.tenant=NEW.tenant AND h.buyer=NEW.buyer AND h.request_id=NEW.request_id
   AND h.sku=NEW.sku AND h.state='pending'
 ) THEN RETURN NEW; END IF;
 IF TG_TABLE_NAME='checkouts' THEN net:=NEW.withheld; END IF;
 LOOP
   SELECT * INTO a FROM supply_agreements WHERE retailer=shop AND sku=product FOR UPDATE;
   IF NOT FOUND THEN EXIT; END IF;
   IF TG_TABLE_NAME='purchases' THEN
     IF NEW.channel<>'store' THEN
       RAISE EXCEPTION '供货商品不可通过分销接口再次转供' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
     END IF;
   END IF;
   IF a.state<>'active' OR a.expires<=clock_timestamp() OR a.used>=a.units OR a.cents<>expected
    OR a.depth<level OR a.supplier=ANY(visited) OR NEW.price<NEW.cost OR NEW.kind<>'license'
    OR NOT NEW.instant OR NEW.warranty_days<a.warranty THEN
     RAISE EXCEPTION '授权不可用' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
   END IF;
   SELECT * INTO item FROM offers o WHERE o.tenant=a.supplier AND o.sku=a.source
    AND o.kind='license' AND o.instant AND o.published AND NOT o.restricted AND o.available>0
    AND o.variant=a.variant AND o.warranty_days>=a.warranty AND o.cost<=a.cents FOR UPDATE;
   IF NOT FOUND OR EXISTS(SELECT FROM tenants WHERE tenant=a.supplier AND paused)
    OR EXISTS(SELECT FROM consignment_offers WHERE tenant=a.supplier AND sku=a.source)
    OR EXISTS(SELECT FROM asset_rules WHERE tenant=a.supplier AND sku=a.source) THEN
     RAISE EXCEPTION '上游规格不符或缺货' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
   END IF;
   SELECT parent,agent INTO book,owner_id FROM branches WHERE branch=shop;
   IF NOT FOUND THEN book:=shop;owner_id:=a.recipient; END IF;
   IF NOT EXISTS(SELECT FROM accounts w WHERE w.tenant=book AND w.buyer=owner_id AND NOT w.suspended
      AND w.role=CASE WHEN shop=book THEN 'admin' ELSE 'agent' END) THEN
     RAISE EXCEPTION '采购账户不可用' USING ERRCODE='23514',CONSTRAINT='partnership_stale';
   END IF;
   UPDATE supply_agreements SET used=used+1 WHERE id=a.id;
   UPDATE offers SET available=available-1,version=version+1 WHERE tenant=a.supplier AND sku=a.source;
   INSERT INTO supply_steps(withheld,tenant,buyer,request_id,hop,agreement,supplier,source,retailer,payer,owner_id,cents,cost)
   VALUES(net AND level=0,NEW.tenant,NEW.buyer,NEW.request_id,level,a.id,a.supplier,a.source,shop,book,owner_id,a.cents,item.cost)
   RETURNING id INTO ref;
   IF level>0 OR NOT net THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(book,'partnership:hold:'||ref,'wallet:'||owner_id,'supply_pending:'||owner_id,a.cents);
   END IF;
   visited:=array_append(visited,a.supplier);
   shop:=a.supplier;product:=a.source;expected:=item.cost;level:=level+1;
 END LOOP;
 RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION settle_partnership() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE s supply_steps%ROWTYPE; complete boolean:=NEW.state='claimed';
BEGIN
 FOR s IN SELECT * FROM supply_steps WHERE tenant=NEW.tenant AND buyer=NEW.buyer
    AND request_id=NEW.request_id AND state='held' ORDER BY hop FOR UPDATE LOOP
   UPDATE supply_steps SET state=CASE WHEN complete THEN 'earned' ELSE 'released' END WHERE id=s.id;
   IF complete THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents) VALUES
      (s.payer,'partnership:pay:'||s.id,CASE WHEN s.withheld THEN 'due_to:'||s.retailer ELSE 'supply_pending:'||s.owner_id END,
       CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,s.cents),
      (s.retailer,'partnership:stock:'||s.id,'inventory',CASE WHEN s.withheld THEN 'due_from:'||s.payer ELSE 'owner_funding' END,s.cents);
     IF s.supplier<>s.payer THEN
       INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
       VALUES(s.supplier,'partnership:sale:'||s.id,'due_from:'||s.payer,'sales',s.cents);
     END IF;
     IF s.cost>0 THEN
       INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
       VALUES(s.supplier,'partnership:cost:'||s.id,'cost_of_sales','inventory',s.cost);
     END IF;
   ELSE
     UPDATE supply_agreements SET used=used-1 WHERE id=s.agreement;
     UPDATE offers SET available=available+1,version=version+1 WHERE tenant=s.supplier AND sku=s.source;
     IF NOT s.withheld THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
     VALUES(s.payer,'partnership:release:'||s.id,'supply_pending:'||s.owner_id,'wallet:'||s.owner_id,s.cents);
     END IF;
   END IF;
 END LOOP;
 RETURN NEW;
END $$;

CREATE OR REPLACE VIEW partnership_sales WITH (security_barrier=true) AS
 SELECT x.book AS tenant,'partnership:'||x.kind||':'||s.id AS event,x.debit,x.credit,x.cents
 FROM supply_steps s CROSS JOIN LATERAL (VALUES
   (s.payer,'hold','wallet:'||s.owner_id,'supply_pending:'||s.owner_id,s.cents,NOT s.withheld),
   (s.payer,'release','supply_pending:'||s.owner_id,'wallet:'||s.owner_id,s.cents,s.state='released' AND NOT s.withheld),
   (s.payer,'pay',CASE WHEN s.withheld THEN 'due_to:'||s.retailer ELSE 'supply_pending:'||s.owner_id END,CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,s.cents,s.state='earned'),
   (s.supplier,'sale','due_from:'||s.payer,'sales',s.cents,s.state='earned' AND s.supplier<>s.payer),
   (s.supplier,'cost','cost_of_sales','inventory',s.cost,s.state='earned' AND s.cost>0),
   (s.retailer,'stock','inventory',CASE WHEN s.withheld THEN 'due_from:'||s.payer ELSE 'owner_funding' END,s.cents,s.state='earned')
 ) x(book,kind,debit,credit,cents,required)
 WHERE x.required AND (current_setting('accthub.tenant',true) IN ('system',x.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE'));

CREATE OR REPLACE VIEW partnership_ledger WITH (security_barrier=true) AS
 SELECT * FROM partnership_sales
 UNION ALL
 SELECT x.book,'partnership:'||x.kind||':'||s.id,x.debit,x.credit,s.cents
 FROM supply_steps s CROSS JOIN LATERAL (VALUES
  (s.payer,'return',CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,CASE WHEN s.withheld THEN 'due_to:'||s.retailer ELSE 'wallet:'||s.owner_id END,true),
  (s.supplier,'cancel_sale','sales','due_from:'||s.payer,s.supplier<>s.payer),
  (s.retailer,'rebate',CASE WHEN s.withheld THEN 'due_from:'||s.payer ELSE 'owner_funding' END,'cost_of_sales',true)
 ) x(book,kind,debit,credit,required)
 WHERE s.returned AND x.required AND (current_setting('accthub.tenant',true) IN ('system',x.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE'));
