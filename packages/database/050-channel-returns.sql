-- 可退款的收款记录必须与渠道、商户、交易号、客户和金额完全一致。
ALTER TABLE alipay_topups ADD UNIQUE(tenant,buyer,id,merchant,trade_no,cents);
ALTER TABLE epay_topups ADD UNIQUE(tenant,buyer,id,merchant,trade_no,cents);
CREATE TABLE channel_returns (
 provider text NOT NULL CHECK(provider IN ('alipay','epay')),
 tenant uuid NOT NULL,
 topup uuid NOT NULL,
 merchant text NOT NULL,
 buyer uuid NOT NULL,
 actor uuid NOT NULL CHECK(actor<>buyer),
 trade_no text NOT NULL,
 cents bigint NOT NULL CHECK(cents>0),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 240),
 request_no text NOT NULL UNIQUE DEFAULT replace(gen_random_uuid()::text,'-',''),
 refund_id text,
 state text NOT NULL DEFAULT 'unknown' CHECK(state IN ('unknown','succeeded','failed')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 resolved_at timestamptz,
 attempts integer NOT NULL DEFAULT 0,
 next_check timestamptz NOT NULL DEFAULT clock_timestamp()+interval '1 minute',
 alipay_id uuid GENERATED ALWAYS AS (CASE WHEN provider='alipay' THEN topup END) STORED,
 epay_id uuid GENERATED ALWAYS AS (CASE WHEN provider='epay' THEN topup END) STORED,
 PRIMARY KEY(provider,topup),
 UNIQUE(provider,merchant,refund_id),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,buyer,alipay_id,merchant,trade_no,cents) REFERENCES alipay_topups(tenant,buyer,id,merchant,trade_no,cents),
 FOREIGN KEY(tenant,buyer,epay_id,merchant,trade_no,cents) REFERENCES epay_topups(tenant,buyer,id,merchant,trade_no,cents),
 CHECK((state='unknown')=(resolved_at IS NULL)),
 CHECK((state='unknown')=(refund_id IS NULL))
);
CREATE INDEX channel_returns_due ON channel_returns(tenant,provider,merchant,next_check,topup) WHERE resolved_at IS NULL;
CREATE TRIGGER channel_return_terminal BEFORE UPDATE ON channel_returns FOR EACH ROW WHEN(OLD.resolved_at IS NOT NULL) EXECUTE FUNCTION ledger_refuse_change();
GRANT SELECT,INSERT,UPDATE(state,refund_id,resolved_at,attempts,next_check) ON channel_returns TO accthub_runtime;
