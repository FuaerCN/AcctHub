-- 每条边保存上级可分配的毛利比例，订单确认后另存不可变快照。
CREATE TABLE agent_relations (
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  parent uuid NOT NULL,
  bps integer NOT NULL CHECK (bps BETWEEN 1 AND 10000),
  PRIMARY KEY (tenant,buyer),
  FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer),
  FOREIGN KEY (tenant,parent) REFERENCES accounts(tenant,buyer),
  CHECK (buyer <> parent)
);
CREATE INDEX agent_children ON agent_relations(tenant,parent);

ALTER TABLE purchases ADD UNIQUE (tenant,id);
CREATE TABLE commission_plan (
  tenant uuid NOT NULL,
  purchase uuid NOT NULL,
  beneficiary uuid NOT NULL,
  depth integer NOT NULL CHECK (depth BETWEEN 1 AND 32),
  bps integer NOT NULL CHECK (bps BETWEEN 1 AND 10000),
  cents bigint NOT NULL CHECK (cents >= 0),
  PRIMARY KEY (tenant,purchase,beneficiary),
  UNIQUE (tenant,purchase,depth),
  FOREIGN KEY (tenant,purchase) REFERENCES purchases(tenant,id),
  FOREIGN KEY (tenant,beneficiary) REFERENCES accounts(tenant,buyer)
);
CREATE TRIGGER commission_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON commission_plan
FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();

CREATE TABLE withdrawals (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  request_id uuid NOT NULL,
  cents bigint NOT NULL CHECK (cents > 0),
  state text NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','paid','rejected')),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  reviewer uuid,
  reviewed_at timestamptz,
  payer uuid,
  paid_at timestamptz,
  reference text CHECK (length(btrim(reference)) BETWEEN 1 AND 120),
  UNIQUE (tenant,buyer,request_id),
  UNIQUE (tenant,reference),
  FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer),
  FOREIGN KEY (tenant,reviewer) REFERENCES accounts(tenant,buyer),
  FOREIGN KEY (tenant,payer) REFERENCES accounts(tenant,buyer),
  CHECK ((reviewer IS NOT NULL) = (state <> 'pending')),
  CHECK ((reviewed_at IS NOT NULL) = (state <> 'pending')),
  CHECK ((payer IS NOT NULL) = (state = 'paid')),
  CHECK ((paid_at IS NOT NULL) = (state = 'paid')),
  CHECK ((reference IS NOT NULL) = (state = 'paid')),
  CHECK (reviewer <> buyer AND payer <> buyer)
);
CREATE INDEX withdrawals_queue ON withdrawals(tenant,state,created_at);
