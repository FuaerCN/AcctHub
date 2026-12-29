-- 只有一个入账触发器。先按固定顺序锁定并更新借贷两侧，再投影专款，任一步失败整笔回滚。
DROP TRIGGER wallet_branch ON ledger_entries;
DROP FUNCTION charge_branch();

CREATE FUNCTION project_branch(entry ledger_entries) RETURNS void LANGUAGE plpgsql
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 book uuid;
 owner_key uuid;
 shop uuid;
 outflow boolean := entry.debit LIKE 'wallet:%';
BEGIN
 IF entry.tenant !~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' THEN RETURN; END IF;
 book:=entry.tenant::uuid;
 SELECT agent INTO owner_key FROM branches
 WHERE parent=book AND 'wallet:'||agent=CASE WHEN outflow THEN entry.debit ELSE entry.credit END
 GROUP BY agent HAVING count(*)>1;
 IF owner_key IS NULL THEN RETURN; END IF;
 shop:=capital_branch(book,owner_key,entry.event);
 IF shop IS NOT NULL THEN
  INSERT INTO capital_moves(parent,agent,branch,revision,amount,event)
  VALUES(book,owner_key,shop,coalesce((SELECT revision FROM branch_capital WHERE branch=shop),0)+1,
         CASE WHEN outflow THEN -entry.cents ELSE entry.cents END,entry.event);
 ELSIF outflow AND (SELECT cents FROM ledger_balances WHERE tenant=entry.tenant AND account=entry.debit)
            <(SELECT sum(cents) FROM branch_capital WHERE parent=book AND agent=owner_key) THEN
  RAISE EXCEPTION '已分配额度不可重复使用' USING ERRCODE='23514',CONSTRAINT='ledger_wallet_nonnegative';
 END IF;
 RETURN;
END $$;
REVOKE ALL ON FUNCTION project_branch(ledger_entries) FROM PUBLIC,accthub_runtime;

CREATE OR REPLACE FUNCTION ledger_apply() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
    target text;
BEGIN
    FOR target IN SELECT name FROM (VALUES (NEW.debit), (NEW.credit)) AS accounts(name) ORDER BY name COLLATE "C"
    LOOP
        INSERT INTO ledger_balances(tenant, account) VALUES (NEW.tenant, target)
            ON CONFLICT (tenant, account) DO NOTHING;
        UPDATE ledger_balances
        SET cents = cents + CASE WHEN target = NEW.credit THEN NEW.cents ELSE -NEW.cents END
        WHERE tenant = NEW.tenant AND account = target;
    END LOOP;
    IF NEW.debit LIKE 'wallet:%' OR NEW.credit LIKE 'wallet:%' THEN
        PERFORM project_branch(NEW);
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION ledger_apply() FROM PUBLIC,accthub_runtime;
