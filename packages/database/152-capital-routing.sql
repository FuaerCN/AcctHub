-- 资金归属只读取原始业务凭证。调用方传入账套、钱包所有者和完整事件号。
-- 保持调用者权限，禁止运行角色通过内部函数查询其他店铺的凭证。
CREATE FUNCTION capital_branch(book uuid, owner_key uuid, journal text) RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 kind text := split_part(journal,':',1);
 action text := split_part(journal,':',2);
 ref uuid;
BEGIN
 IF kind NOT IN ('reserve','refund','reversal','wholesale','fee_hold','fee_reversed','fee_released','partial_fee','partnership') THEN RETURN NULL; END IF;
 IF kind='partnership' AND action NOT IN ('hold','release','return') THEN RETURN NULL; END IF;
 ref := CASE WHEN kind='partnership' THEN split_part(journal,':',3) ELSE action END::uuid;
 IF journal<>(kind||':'||CASE WHEN kind='partnership' THEN action||':' ELSE '' END||ref) THEN RETURN NULL; END IF;
 CASE
 WHEN kind IN ('reserve','refund','reversal') THEN
  RETURN (SELECT procurement_branch FROM purchases WHERE tenant=book AND id=ref AND buyer=owner_key);
 WHEN kind='wholesale' THEN
  RETURN (SELECT branch FROM prepurchase_receipts WHERE tenant=book AND id=ref AND agent=owner_key);
 WHEN kind IN ('fee_hold','fee_reversed','fee_released') THEN
  RETURN (SELECT branch FROM shop_fees WHERE tenant=book AND id=ref AND agent=owner_key);
 WHEN kind='partial_fee' THEN
  RETURN (SELECT f.branch FROM shop_fees f JOIN partial_fee_returns r ON f.id=r.fee
          WHERE f.tenant=book AND r.refund=ref AND f.agent=owner_key);
 WHEN action='return' THEN
  RETURN (SELECT s.retailer FROM supply_steps s JOIN supply_refunds r ON r.step=s.id
          WHERE s.payer=book AND r.id=ref AND s.owner_id=owner_key AND r.approved);
 ELSE
  RETURN (SELECT retailer FROM supply_steps WHERE payer=book AND id=ref AND owner_id=owner_key);
 END CASE;
END $$;
REVOKE ALL ON FUNCTION capital_branch(uuid,uuid,text) FROM PUBLIC,accthub_runtime;

-- 余额行已由 ledger_project 锁定。无归属的个人支出不得动用已分配专款。
CREATE OR REPLACE FUNCTION charge_branch() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 book uuid;
 owner_key uuid;
 shop uuid;
 outflow boolean := NEW.debit LIKE 'wallet:%';
BEGIN
 IF NEW.tenant !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN NEW; END IF;
 book:=NEW.tenant::uuid;
 SELECT agent INTO owner_key FROM branches
 WHERE parent=book AND 'wallet:'||agent=CASE WHEN outflow THEN NEW.debit ELSE NEW.credit END
 GROUP BY agent HAVING count(*)>1;
 IF owner_key IS NULL THEN RETURN NEW; END IF;
 shop:=capital_branch(book,owner_key,NEW.event);
 IF shop IS NOT NULL THEN
  INSERT INTO capital_moves(parent,agent,branch,revision,amount,event)
  VALUES(book,owner_key,shop,coalesce((SELECT revision FROM branch_capital WHERE branch=shop),0)+1,
         CASE WHEN outflow THEN -NEW.cents ELSE NEW.cents END,NEW.event);
 ELSIF outflow AND (SELECT cents FROM ledger_balances WHERE tenant=NEW.tenant AND account=NEW.debit)
            <(SELECT sum(cents) FROM branch_capital WHERE parent=book AND agent=owner_key) THEN
  RAISE EXCEPTION '已分配额度不可重复使用' USING ERRCODE='23514',CONSTRAINT='ledger_wallet_nonnegative';
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION charge_branch(),apply_capital() FROM PUBLIC,accthub_runtime;
