-- 每次变更追加新版本，零额度停止新采购，不影响原单核对。
CREATE TABLE upstream_budgets (
 tenant uuid NOT NULL,
 version integer NOT NULL CHECK(version>0),
 actor uuid NOT NULL,
 cents bigint NOT NULL CHECK(cents>=0),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON upstream_budgets TO accthub_runtime;
REVOKE UPDATE ON upstream_orders FROM accthub_runtime;
GRANT UPDATE(state,remote_id,imported_at) ON upstream_orders TO accthub_runtime;
CREATE INDEX upstream_spent ON upstream_orders(tenant,imported_at) INCLUDE(cents) WHERE state='imported';
