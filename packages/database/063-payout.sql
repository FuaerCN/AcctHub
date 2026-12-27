-- 同一提现单只能向一个网关提交一次，查单固定使用原提现号。
ALTER TABLE withdrawals ADD UNIQUE(tenant,id,buyer,cents);
CREATE TABLE payout_requests(
 id uuid PRIMARY KEY,tenant uuid NOT NULL,buyer uuid NOT NULL,cents bigint NOT NULL,
 actor uuid CHECK(actor<>buyer),merchant text NOT NULL,endpoint text NOT NULL,
 recipient text NOT NULL,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 next_check timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 minute',
 state text NOT NULL DEFAULT 'approved' CHECK(state IN ('approved','unknown','paid','failed','cancelled')),
 submitted_at timestamptz,
 reference text, resolved_at timestamptz,
 FOREIGN KEY(tenant,id,buyer,cents) REFERENCES withdrawals(tenant,id,buyer,cents),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 UNIQUE(endpoint,merchant,reference),
 CHECK((state IN ('approved','unknown'))=(resolved_at IS NULL)),
 CHECK((state IN ('unknown','paid','failed'))=(actor IS NOT NULL)),
 CHECK((actor IS NOT NULL)=(submitted_at IS NOT NULL)), CHECK((state='paid')=(reference IS NOT NULL))
);
CREATE INDEX payout_due ON payout_requests(next_check,id) WHERE state='unknown';
CREATE TRIGGER payout_terminal BEFORE UPDATE ON payout_requests FOR EACH ROW WHEN(OLD.state NOT IN ('approved','unknown')) EXECUTE FUNCTION ledger_refuse_change();
GRANT SELECT,INSERT,UPDATE(actor,submitted_at,state,reference,resolved_at,next_check) ON payout_requests TO accthub_runtime;


CREATE TRIGGER payout_open BEFORE UPDATE ON payout_requests FOR EACH ROW WHEN(OLD.state='approved' AND NEW.state='unknown') EXECUTE FUNCTION require_trading();
