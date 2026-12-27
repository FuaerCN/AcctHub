-- 每笔原始充值至多一笔整单退款。待核对期间资金保留，禁止再次发起。
ALTER TABLE topups ADD UNIQUE(tenant,buyer,id,payment_id,cents,live);
CREATE TABLE stripe_returns (
  topup uuid PRIMARY KEY,
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  actor uuid NOT NULL,
  cents bigint NOT NULL CHECK(cents>0),
  live boolean NOT NULL,
  payment_id text NOT NULL UNIQUE,
  reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 240),
  state text NOT NULL DEFAULT 'unknown' CHECK(state IN ('unknown','pending','succeeded','failed')),
  refund_id text UNIQUE,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  resolved_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  next_check timestamptz NOT NULL DEFAULT clock_timestamp()+interval '2 minutes',
  FOREIGN KEY (tenant,buyer,topup,payment_id,cents,live) REFERENCES topups(tenant,buyer,id,payment_id,cents,live),
  FOREIGN KEY (tenant,actor) REFERENCES accounts(tenant,buyer),
  CHECK(actor<>buyer),
  CHECK((state='unknown')=(refund_id IS NULL)),
  CHECK((state IN ('succeeded','failed'))=(resolved_at IS NOT NULL))
);
CREATE INDEX stripe_returns_due ON stripe_returns(live,next_check,topup) WHERE resolved_at IS NULL;
CREATE FUNCTION protect_stripe_return() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.resolved_at IS NOT NULL OR (OLD.refund_id IS NOT NULL AND NEW.refund_id IS DISTINCT FROM OLD.refund_id)
 THEN RAISE EXCEPTION '已确认的退款凭据不可覆盖'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER frozen_return BEFORE UPDATE ON stripe_returns FOR EACH ROW EXECUTE FUNCTION protect_stripe_return();
GRANT SELECT,INSERT,UPDATE(state,refund_id,resolved_at,attempts,next_check) ON stripe_returns TO accthub_runtime;
