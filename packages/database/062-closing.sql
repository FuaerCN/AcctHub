-- 期末只保存核对证据与汇总，逐笔事实仍来自原始凭证。
CREATE TABLE period_checks(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),tenant uuid NOT NULL REFERENCES tenants(tenant),
 actor uuid NOT NULL, checked_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 starts date NOT NULL, ends date NOT NULL CHECK(ends>starts AND ends-starts<=366),
 outcome text NOT NULL CHECK(outcome IN ('closed','ready','blocked')),
 issues integer NOT NULL CHECK(issues>=0), evidence jsonb NOT NULL, totals jsonb NOT NULL,
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 CHECK((outcome='blocked')=(issues>0))
);
CREATE UNIQUE INDEX period_once ON period_checks(tenant,starts) WHERE outcome='closed';
CREATE INDEX period_boundary ON period_checks((tenant::text),ends) WHERE outcome='closed';
CREATE INDEX period_latest ON period_checks(tenant,checked_at DESC);
CREATE TRIGGER period_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON period_checks
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER statement_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON statement_checks
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
GRANT SELECT,INSERT ON period_checks TO accthub_runtime;
REVOKE INSERT ON ledger_entries FROM accthub_runtime;
GRANT INSERT(tenant,event,debit,credit,cents) ON ledger_entries TO accthub_runtime;

-- 核对与记账共享租户锁，关账独占。禁止用旧快照向已结期间补记。
CREATE FUNCTION period_gate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('close:'||NEW.tenant::text,0));
 IF TG_TABLE_NAME='ledger_entries' THEN
  IF (current_setting('transaction_isolation') IN ('repeatable read','serializable')
     AND NEW.posted_at < date_trunc('day',clock_timestamp(),'UTC'))
   OR EXISTS(SELECT 1 FROM period_checks c WHERE c.tenant::text=NEW.tenant AND c.outcome='closed'
      AND NEW.posted_at < (c.ends::timestamp AT TIME ZONE 'UTC'))
  THEN RAISE EXCEPTION '已结期间禁止补记，请在本期冲正'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER period_ledger BEFORE INSERT ON ledger_entries FOR EACH ROW EXECUTE FUNCTION period_gate();
CREATE TRIGGER period_statement BEFORE INSERT ON statement_checks FOR EACH ROW EXECUTE FUNCTION period_gate();
