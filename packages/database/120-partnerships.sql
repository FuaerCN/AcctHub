-- 经销归属和供货协议分开。每次重新签约产生新记录，成交时冻结供货方、资金账户和成本。
CREATE TABLE supply_agreements (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 supplier uuid NOT NULL, source uuid NOT NULL, proposer uuid NOT NULL,
 retailer uuid NOT NULL REFERENCES tenants(tenant), sku uuid, recipient uuid,
 version int NOT NULL CHECK(version>0),
 cents bigint NOT NULL CHECK(cents BETWEEN 1 AND 999999999999),
 units int NOT NULL CHECK(units BETWEEN 1 AND 10000),
 used int NOT NULL DEFAULT 0 CHECK(used BETWEEN 0 AND units),
 depth int NOT NULL CHECK(depth BETWEEN 0 AND 8),
 warranty int NOT NULL CHECK(warranty BETWEEN 0 AND 3650),
 variant text NOT NULL, terms text NOT NULL CHECK(length(terms)<=500),
 expires timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','active','ended')),
 decided_at timestamptz, ended_at timestamptz, proposed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 accepted_title text, accepted_price bigint CHECK(accepted_price>=cents),
 UNIQUE(supplier,source,retailer,version), UNIQUE(retailer,sku),
 FOREIGN KEY(supplier,source) REFERENCES offers(tenant,sku),
 FOREIGN KEY(retailer,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(supplier,proposer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(retailer,recipient) REFERENCES accounts(tenant,buyer),
 CHECK(supplier<>retailer),
 CHECK((state='ended')=(ended_at IS NOT NULL)),
 CHECK((state<>'active' OR sku IS NOT NULL) AND (state<>'pending' OR sku IS NULL)),
 CHECK((sku IS NULL)=(recipient IS NULL) AND (sku IS NULL)=(decided_at IS NULL)
  AND (sku IS NULL)=(accepted_title IS NULL) AND (sku IS NULL)=(accepted_price IS NULL))
);
CREATE UNIQUE INDEX one_supply_pair ON supply_agreements(supplier,source,retailer) WHERE state<>'ended';
CREATE INDEX supply_incoming ON supply_agreements(retailer,proposed_at DESC);
CREATE TABLE supply_steps (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant uuid NOT NULL,buyer uuid NOT NULL,request_id uuid NOT NULL,
 hop int NOT NULL CHECK(hop BETWEEN 0 AND 8), agreement uuid NOT NULL REFERENCES supply_agreements(id),
 supplier uuid NOT NULL, source uuid NOT NULL, retailer uuid NOT NULL,
 payer uuid NOT NULL, owner_id uuid NOT NULL, cents bigint NOT NULL CHECK(cents>0),
 cost bigint NOT NULL CHECK(cost BETWEEN 0 AND cents),
 state text NOT NULL DEFAULT 'held' CHECK(state IN ('held','earned','released')),
 UNIQUE(tenant,buyer,request_id,hop),UNIQUE(tenant,buyer,request_id,supplier),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(payer,owner_id) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(supplier,source) REFERENCES offers(tenant,sku)
);
CREATE INDEX supply_by_agreement ON supply_steps(agreement);
ALTER TABLE supply_agreements ENABLE ROW LEVEL SECURITY;
ALTER TABLE supply_steps ENABLE ROW LEVEL SECURITY;
CREATE POLICY agreement_system ON supply_agreements FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true)='system') WITH CHECK (current_setting('accthub.tenant',true)='system');
CREATE POLICY step_system ON supply_steps FOR SELECT TO accthub_runtime USING (current_setting('accthub.tenant',true)='system');
GRANT SELECT,INSERT,UPDATE(sku,recipient,state,decided_at,ended_at,accepted_title,accepted_price) ON supply_agreements TO accthub_runtime;
GRANT SELECT ON supply_steps TO accthub_runtime;

-- 直接钱包下单与预留结算共用。下游只消耗销售配额，最终供货方只扣减一次真实库存。
CREATE FUNCTION hold_partnership() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 a supply_agreements%ROWTYPE;
 item offers%ROWTYPE;
 shop uuid:=NEW.tenant; product uuid:=NEW.sku; expected bigint:=NEW.cost;
 visited uuid[]:=ARRAY[NEW.tenant]; level int:=0;
 book uuid; owner_id uuid; ref uuid;
BEGIN
 IF TG_TABLE_NAME='purchases' AND EXISTS(
   SELECT FROM checkouts h WHERE h.tenant=NEW.tenant AND h.buyer=NEW.buyer AND h.request_id=NEW.request_id
   AND h.sku=NEW.sku AND h.state='pending'
 ) THEN RETURN NEW; END IF;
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
   INSERT INTO supply_steps(tenant,buyer,request_id,hop,agreement,supplier,source,retailer,payer,owner_id,cents,cost)
   VALUES(NEW.tenant,NEW.buyer,NEW.request_id,level,a.id,a.supplier,a.source,shop,book,owner_id,a.cents,item.cost)
   RETURNING id INTO ref;
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(book,'partnership:hold:'||ref,'wallet:'||owner_id,'supply_pending:'||owner_id,a.cents);
   visited:=array_append(visited,a.supplier);
   shop:=a.supplier;product:=a.source;expected:=item.cost;level:=level+1;
 END LOOP;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION hold_partnership() FROM PUBLIC;
CREATE TRIGGER checkout_partnership AFTER INSERT ON checkouts FOR EACH ROW EXECUTE FUNCTION hold_partnership();
CREATE TRIGGER sale_partnership AFTER INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION hold_partnership();

-- 只消费原预留。协议终止、过期、修改和重新签约均不影响已预留交易。
CREATE FUNCTION settle_partnership() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE s supply_steps%ROWTYPE; complete boolean:=NEW.state='claimed';
BEGIN
 FOR s IN SELECT * FROM supply_steps WHERE tenant=NEW.tenant AND buyer=NEW.buyer
    AND request_id=NEW.request_id AND state='held' ORDER BY hop FOR UPDATE LOOP
   UPDATE supply_steps SET state=CASE WHEN complete THEN 'earned' ELSE 'released' END WHERE id=s.id;
   IF complete THEN
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents) VALUES
      (s.payer,'partnership:pay:'||s.id,'supply_pending:'||s.owner_id,
       CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,s.cents),
      (s.retailer,'partnership:stock:'||s.id,'inventory','owner_funding',s.cents);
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
     INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
     VALUES(s.payer,'partnership:release:'||s.id,'supply_pending:'||s.owner_id,'wallet:'||s.owner_id,s.cents);
   END IF;
 END LOOP;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION settle_partnership() FROM PUBLIC;
CREATE TRIGGER sale_partnership_finish AFTER UPDATE OF state ON purchases FOR EACH ROW
 WHEN(OLD.state='reserved' AND NEW.state IN ('claimed','refunded')) EXECUTE FUNCTION settle_partnership();
CREATE TRIGGER checkout_partnership_release AFTER UPDATE OF state ON checkouts FOR EACH ROW
 WHEN(OLD.state='pending' AND NEW.state IN ('cancelled','expired')) EXECUTE FUNCTION settle_partnership();

CREATE VIEW partnership_ledger WITH (security_barrier=true) AS
 SELECT x.book AS tenant,'partnership:'||x.kind||':'||s.id AS event,x.debit,x.credit,x.cents
 FROM supply_steps s CROSS JOIN LATERAL (VALUES
   (s.payer,'hold','wallet:'||s.owner_id,'supply_pending:'||s.owner_id,s.cents,true),
   (s.payer,'release','supply_pending:'||s.owner_id,'wallet:'||s.owner_id,s.cents,s.state='released'),
   (s.payer,'pay','supply_pending:'||s.owner_id,CASE WHEN s.supplier=s.payer THEN 'sales' ELSE 'due_to:'||s.supplier END,s.cents,s.state='earned'),
   (s.supplier,'sale','due_from:'||s.payer,'sales',s.cents,s.state='earned' AND s.supplier<>s.payer),
   (s.supplier,'cost','cost_of_sales','inventory',s.cost,s.state='earned' AND s.cost>0),
   (s.retailer,'stock','inventory','owner_funding',s.cents,s.state='earned')
 ) x(book,kind,debit,credit,cents,required)
 WHERE x.required AND (current_setting('accthub.tenant',true) IN ('system',x.book::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE'));
GRANT SELECT ON partnership_ledger TO accthub_runtime;
ALTER TABLE portable_ledger DROP CONSTRAINT portable_ledger_event_check;
ALTER TABLE portable_ledger ADD CHECK(split_part(event,':',1) IN ('procure','wholesale','wholesale_cost','fee_hold','fee_earned','fee_released','fee_reversed','partnership'));
