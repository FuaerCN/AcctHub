CREATE INDEX orders_by_store ON purchases(tenant,created_at DESC,id DESC);
CREATE TABLE operator_refunds(
 tenant uuid NOT NULL,order_id uuid NOT NULL,actor uuid NOT NULL,
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 300),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,order_id),
 FOREIGN KEY (tenant,order_id) REFERENCES purchases(tenant,id),
 FOREIGN KEY (tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TRIGGER operator_refunds_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON operator_refunds
FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
GRANT INSERT,SELECT ON operator_refunds TO accthub_runtime;
