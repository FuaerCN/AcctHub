-- 每个适用范围只保存当前费率，成交时在独立记录中固化全部计价依据。
CREATE TABLE shop_fee_rules (
 tenant uuid NOT NULL REFERENCES tenants(tenant), actor uuid NOT NULL,
 branch uuid REFERENCES branches(branch), sku uuid, plan text,
 fixed bigint NOT NULL CHECK(fixed BETWEEN 0 AND 999999999999),
 bps integer NOT NULL CHECK(bps BETWEEN 0 AND 10000),
 cap bigint CHECK(cap BETWEEN 1 AND 999999999999),
 revision integer NOT NULL CHECK(revision>0), enabled boolean NOT NULL,
 CHECK (sku IS NULL OR branch IS NOT NULL), CHECK (plan IS NULL OR branch IS NULL),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(branch,sku) REFERENCES offers(tenant,sku),
 UNIQUE NULLS NOT DISTINCT(tenant,branch,sku,plan)
);
CREATE TABLE shop_plans (
 tenant uuid NOT NULL, branch uuid PRIMARY KEY REFERENCES branches(branch),
 plan text CHECK(length(plan) BETWEEN 1 AND 64),
 actor uuid NOT NULL, FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE shop_fees (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), tenant uuid NOT NULL, agent uuid NOT NULL,
 branch uuid NOT NULL, sku uuid NOT NULL,buyer uuid NOT NULL,request_id uuid NOT NULL,
 basis bigint NOT NULL CHECK(basis>0), cents bigint NOT NULL CHECK(cents BETWEEN 0 AND basis),
 rule jsonb NOT NULL, state text NOT NULL CHECK(state IN ('held','earned','released','reversed')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,agent,branch) REFERENCES branches(parent,agent,branch),
 FOREIGN KEY(branch,sku) REFERENCES offers(tenant,sku),
 UNIQUE(branch,buyer,request_id)
);
CREATE INDEX shop_fee_report ON shop_fees(tenant,agent,created_at DESC);
ALTER TABLE shop_fee_rules ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_plans ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_fees ENABLE ROW LEVEL SECURITY;
CREATE POLICY rules_owner ON shop_fee_rules FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text AND
 (branch IS NULL OR EXISTS(SELECT FROM branches b WHERE b.parent=shop_fee_rules.tenant AND b.branch=shop_fee_rules.branch)));
CREATE POLICY plans_owner ON shop_plans FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)=tenant::text)
 WITH CHECK(current_setting('accthub.tenant',true)=tenant::text AND
 EXISTS(SELECT FROM branches b WHERE b.parent=shop_plans.tenant AND b.branch=shop_plans.branch));
CREATE POLICY fees_owner ON shop_fees FOR SELECT TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE ON shop_fee_rules,shop_plans TO accthub_runtime;
GRANT SELECT ON shop_fees TO accthub_runtime;

-- 跨账套只允许订单触发。来源取自开店记录，不能由买家指定扣款人或收款人。
CREATE FUNCTION hold_shop_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE owner branches%ROWTYPE; r shop_fee_rules%ROWTYPE; fee bigint; base bigint; ref uuid;
BEGIN
 IF TG_TABLE_NAME='purchases' THEN
   IF NEW.channel<>'store' THEN RETURN NEW; END IF;
   IF EXISTS(SELECT FROM checkouts WHERE tenant=NEW.tenant AND buyer=NEW.buyer AND request_id=NEW.request_id) THEN RETURN NEW; END IF;
 END IF;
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
 INSERT INTO shop_fees(tenant,agent,branch,sku,buyer,request_id,basis,cents,rule,state)
 VALUES(owner.parent,owner.agent,NEW.tenant,NEW.sku,NEW.buyer,NEW.request_id,base,fee,to_jsonb(r)-'actor','held')
 RETURNING id INTO ref;
 IF fee>0 THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(owner.parent,'fee_hold:'||ref,'wallet:'||owner.agent,'fee_pending:'||owner.agent,fee);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_fee AFTER INSERT ON checkouts FOR EACH ROW EXECUTE FUNCTION hold_shop_fee();
CREATE TRIGGER sale_fee AFTER INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION hold_shop_fee();

CREATE FUNCTION settle_shop_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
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
 IF FOUND AND f.cents>0 THEN
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(f.tenant,'fee_'||dest||':'||f.id,
    CASE WHEN dest='reversed' THEN 'fee_income' ELSE 'fee_pending:'||f.agent END,
    CASE WHEN dest='earned' THEN 'fee_income' ELSE 'wallet:'||f.agent END,f.cents);
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_fee_release AFTER UPDATE OF state ON checkouts FOR EACH ROW
 WHEN (OLD.state='pending' AND NEW.state IN ('cancelled','expired')) EXECUTE FUNCTION settle_shop_fee();
CREATE TRIGGER sale_fee_finish AFTER UPDATE OF state ON purchases FOR EACH ROW
 WHEN (OLD.state='reserved' AND NEW.state IN ('claimed','refunded')) EXECUTE FUNCTION settle_shop_fee();
CREATE TRIGGER sale_fee_reverse AFTER INSERT ON order_reversals FOR EACH ROW EXECUTE FUNCTION settle_shop_fee();
REVOKE ALL ON FUNCTION hold_shop_fee(),settle_shop_fee() FROM PUBLIC;
