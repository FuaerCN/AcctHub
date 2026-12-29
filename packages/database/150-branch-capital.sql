-- 同一经营钱包内的分店专款。调额不产生收入，真实支出仅由账本投影一次。
ALTER TABLE purchases ADD COLUMN procurement_branch uuid;
CREATE TABLE branch_capital (
 parent uuid NOT NULL, agent uuid NOT NULL,branch uuid PRIMARY KEY,
 cents bigint NOT NULL CHECK(cents>=0),revision int NOT NULL DEFAULT 0,
 FOREIGN KEY(parent,agent,branch) REFERENCES branches(parent,agent,branch)
);
CREATE INDEX branch_capital_owner ON branch_capital(parent,agent);
CREATE TABLE capital_moves (
 parent uuid NOT NULL,agent uuid NOT NULL,branch uuid NOT NULL,revision int NOT NULL,
 amount bigint NOT NULL CHECK(amount<>0),event text,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(branch,revision), UNIQUE(parent,event),
 FOREIGN KEY(parent,agent,branch) REFERENCES branches(parent,agent,branch)
);
ALTER TABLE branch_capital ENABLE ROW LEVEL SECURITY;
ALTER TABLE capital_moves ENABLE ROW LEVEL SECURITY;
CREATE POLICY capital_scope ON branch_capital TO accthub_runtime USING(current_setting('accthub.tenant',true) IN ('system',parent::text));
CREATE POLICY moves_scope ON capital_moves TO accthub_runtime USING(current_setting('accthub.tenant',true) IN ('system',parent::text))
 WITH CHECK(current_setting('accthub.tenant',true)='system' AND event IS NULL);
GRANT SELECT ON branch_capital,capital_moves TO accthub_runtime;
GRANT INSERT(parent,agent,branch,revision,amount) ON capital_moves TO accthub_runtime;
CREATE FUNCTION shop_capacity(book uuid,owner_id uuid,shop uuid) RETURNS bigint LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN EXISTS(SELECT FROM branches b WHERE b.parent=book AND b.agent=owner_id AND b.branch<>shop)
 AND EXISTS(SELECT FROM branches b WHERE (b.parent,b.agent,b.branch)=(book,owner_id,shop))
 THEN coalesce((SELECT cents FROM branch_capital c WHERE c.branch=shop),0)
 ELSE coalesce((SELECT cents FROM ledger_balances WHERE tenant=book::text AND account='wallet:'||owner_id),0) END
$$;
REVOKE ALL ON FUNCTION shop_capacity(uuid,uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION shop_capacity(uuid,uuid,uuid) TO accthub_runtime;

CREATE FUNCTION apply_capital() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE wallet bigint;
BEGIN
 SELECT cents INTO wallet FROM ledger_balances WHERE tenant=NEW.parent::text AND account='wallet:'||NEW.agent FOR UPDATE;
 IF wallet IS NULL OR NOT EXISTS(SELECT FROM branches WHERE parent=NEW.parent AND agent=NEW.agent AND branch<>NEW.branch)
 THEN RAISE EXCEPTION '不能分配额度' USING ERRCODE='23514',CONSTRAINT='ledger_wallet_nonnegative'; END IF;
 INSERT INTO branch_capital(parent,agent,branch,cents) VALUES(NEW.parent,NEW.agent,NEW.branch,0) ON CONFLICT DO NOTHING;
 UPDATE branch_capital SET cents=cents+NEW.amount,revision=NEW.revision WHERE branch=NEW.branch AND agent=NEW.agent
 AND parent=NEW.parent AND revision=NEW.revision-1 AND cents+NEW.amount>=0;
 IF NOT FOUND OR wallet<(SELECT sum(cents) FROM branch_capital WHERE parent=NEW.parent AND agent=NEW.agent)
 THEN RAISE EXCEPTION '分店额度不足或已变化' USING ERRCODE='23514',CONSTRAINT='ledger_wallet_nonnegative'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER capital_apply BEFORE INSERT ON capital_moves FOR EACH ROW EXECUTE FUNCTION apply_capital();

-- 排在 ledger_project 之后，复用余额行的事务锁。退款返回原受益分店。
CREATE FUNCTION charge_branch() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
<<charge_branch>> DECLARE book uuid; owner_id uuid; shop uuid; outflow boolean:=NEW.debit LIKE 'wallet:%';
 parts text[]:=string_to_array(NEW.event,':'); balance_now bigint;
BEGIN
 IF NEW.tenant !~ '^[0-9a-f-]{36}$' THEN RETURN NEW; END IF;
 book:=NEW.tenant::uuid;
 SELECT b.agent INTO owner_id FROM branches b WHERE b.parent=book AND 'wallet:'||b.agent=CASE WHEN outflow THEN NEW.debit ELSE NEW.credit END GROUP BY b.agent HAVING count(*)>1;
 IF owner_id IS NULL THEN RETURN NEW; END IF;
 IF parts[1] IN ('reserve','refund','reversal') THEN SELECT procurement_branch INTO shop FROM purchases WHERE tenant=book AND id::text=parts[2] AND buyer=owner_id;
 ELSIF parts[1]='wholesale' THEN SELECT branch INTO shop FROM prepurchase_receipts WHERE tenant=book AND id::text=parts[2] AND agent=owner_id;
 ELSIF parts[1] IN ('fee_hold','fee_reversed','fee_released') THEN SELECT branch INTO shop FROM shop_fees WHERE tenant=book AND id::text=parts[2] AND agent=owner_id;
 ELSIF parts[1]='partial_fee' THEN SELECT f.branch INTO shop FROM shop_fees f JOIN partial_fee_returns r ON f.id=r.fee WHERE f.tenant=book AND r.refund::text=parts[2] AND f.agent=owner_id;
 ELSIF parts[1]='partnership' AND parts[2]='return' THEN SELECT s.retailer INTO shop FROM supply_steps s JOIN supply_refunds r ON r.step=s.id WHERE s.payer=book AND r.id::text=parts[3] AND s.owner_id=charge_branch.owner_id;
 ELSIF parts[1]='partnership' THEN SELECT retailer INTO shop FROM supply_steps WHERE payer=book AND id::text=parts[3] AND supply_steps.owner_id=charge_branch.owner_id;
 END IF;
 IF shop IS NOT NULL THEN
 INSERT INTO capital_moves(parent,agent,branch,revision,amount,event)
 VALUES(book,owner_id,shop,coalesce((SELECT revision FROM branch_capital WHERE branch=shop),0)+1,CASE WHEN outflow THEN -NEW.cents ELSE NEW.cents END,NEW.event);
 ELSIF outflow THEN
 SELECT cents INTO balance_now FROM ledger_balances WHERE tenant=NEW.tenant AND account=NEW.debit;
 IF balance_now<(SELECT sum(cents) FROM branch_capital WHERE parent=book AND agent=owner_id) THEN
 RAISE EXCEPTION '已分配额度不可重复使用' USING ERRCODE='23514',CONSTRAINT='ledger_wallet_nonnegative'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER wallet_branch AFTER INSERT ON ledger_entries FOR EACH ROW WHEN(NEW.debit LIKE 'wallet:%' OR NEW.credit LIKE 'wallet:%') EXECUTE FUNCTION charge_branch();
REVOKE ALL ON FUNCTION apply_capital(),charge_branch() FROM PUBLIC;
CREATE OR REPLACE FUNCTION standby_needed(shop uuid,product uuid,amount bigint) RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT shop_capacity(b.parent,b.agent,b.branch)<coalesce(a.cents,c.cents,0)+CASE WHEN r.fixed IS NULL THEN 0 ELSE least(amount,r.cap,r.fixed+round(amount::numeric*r.bps/10000)::bigint) END
 FROM branches b JOIN offers o ON o.tenant=b.branch AND o.sku=product
 LEFT JOIN supply_agreements a ON a.retailer=b.branch AND a.sku=o.sku
 LEFT JOIN consignment_offers c ON c.tenant=shop AND c.sku=product
 LEFT JOIN LATERAL (
 SELECT * FROM shop_fee_rules f WHERE f.tenant=b.parent AND f.enabled
 AND (f.branch IS NULL OR f.branch=shop) AND (f.sku IS NULL OR f.sku=product)
 AND (f.plan IS NULL OR f.plan=(SELECT plan FROM shop_plans WHERE branch=shop AND tenant=b.parent))
 ORDER BY (f.sku IS NOT NULL) DESC,(f.branch IS NOT NULL) DESC,(f.plan IS NOT NULL) DESC LIMIT 1
 ) r ON true
 WHERE b.branch=shop
$$;
-- 单件每层按付款账户合并资金占用。仅首层可由消费者确认切换代收。
CREATE OR REPLACE FUNCTION supply_capacity(shop uuid, product uuid,funded boolean) RETURNS integer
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
     capacity:=shop_capacity(c.parent,c.agent,c.tenant);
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
     key:=item.tenant::text;
     needed:=coalesce((commitments->>key)::numeric,0)+a.cents;
     commitments:=commitments||jsonb_build_object(key,needed);
     capacity:=shop_capacity(book,owner_id,item.tenant);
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
