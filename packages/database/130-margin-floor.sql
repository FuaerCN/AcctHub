-- 店券与赠金由销售店承担。以成交快照约束本店收款和平台代收，禁止亏损成交。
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
 IF fee>base-NEW.cost THEN
   RAISE EXCEPTION '实付不足以覆盖供货与服务费' USING ERRCODE='23514',CONSTRAINT='negative_margin';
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
