-- 迁出独立店铺时只保留原跨店业务在本账套的凭证依据，运行角色不得补录。
CREATE TABLE portable_ledger (
 tenant uuid NOT NULL REFERENCES tenants(tenant),event text NOT NULL,
 debit text NOT NULL,credit text NOT NULL,cents bigint NOT NULL CHECK(cents>0),
 PRIMARY KEY(tenant,event),CHECK(debit<>credit),
 CHECK(split_part(event,':',1) IN ('procure','wholesale','wholesale_cost','fee_hold','fee_earned','fee_released','fee_reversed'))
);
ALTER TABLE portable_ledger ENABLE ROW LEVEL SECURITY;
CREATE POLICY portable_read ON portable_ledger FOR SELECT TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT ON portable_ledger TO accthub_runtime;
CREATE TRIGGER portable_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON portable_ledger
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
