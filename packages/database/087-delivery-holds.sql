ALTER TABLE fulfillment_approvals ADD COLUMN note text NOT NULL DEFAULT '' CHECK(length(note)<=240);
-- 暂停领取与停止新交易分开记录，退款不受领取开关影响。
CREATE TABLE delivery_holds(
 tenant uuid NOT NULL, version integer NOT NULL CHECK(version>0),
 actor uuid NOT NULL, held boolean NOT NULL, reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 240),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version),FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE delivery_holds ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON delivery_holds FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON delivery_holds TO accthub_runtime;
