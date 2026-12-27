-- 保留已领取事实与采购成本，另记实际退款和退佣应收。
ALTER TABLE withdrawals ADD COLUMN approved_by uuid, ADD COLUMN approved_at timestamptz,
  ADD FOREIGN KEY (tenant,approved_by) REFERENCES accounts(tenant,buyer);
UPDATE withdrawals SET approved_by=reviewer, approved_at=reviewed_at WHERE state IN ('approved','paid');

CREATE TABLE order_reversals (
  tenant uuid NOT NULL,
  order_id uuid NOT NULL,
  actor uuid NOT NULL,
  reason text NOT NULL CHECK (length(btrim(reason)) BETWEEN 1 AND 500),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (tenant,order_id),
  FOREIGN KEY (tenant,order_id) REFERENCES purchases(tenant,id),
  FOREIGN KEY (tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TRIGGER reversal_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON order_reversals
FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();

CREATE TABLE commission_offsets (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant uuid NOT NULL,
  order_id uuid NOT NULL,
  beneficiary uuid NOT NULL,
  source text NOT NULL,
  cents bigint NOT NULL CHECK(cents>0),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY (tenant,order_id) REFERENCES order_reversals(tenant,order_id),
  FOREIGN KEY (tenant,order_id,beneficiary) REFERENCES commission_plan(tenant,purchase,beneficiary)
);
CREATE INDEX commission_account ON commission_plan(tenant,beneficiary,purchase);
CREATE INDEX offset_account ON commission_offsets(tenant,beneficiary,order_id);
CREATE TRIGGER offset_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON commission_offsets
FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();

CREATE VIEW commission_debts AS
  SELECT r.tenant,r.order_id,c.beneficiary,r.created_at,c.cents,
    c.cents-coalesce((SELECT sum(o.cents) FROM commission_offsets o
      WHERE o.tenant=r.tenant AND o.beneficiary=c.beneficiary AND o.order_id=r.order_id),0) AS remaining
  FROM order_reversals r JOIN commission_plan c ON c.tenant=r.tenant AND c.purchase=r.order_id
  WHERE c.cents>0;
