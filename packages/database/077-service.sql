-- 已收外部款与钱包支付分开处理，需原路退回的部分在批准前不得再次消费。
CREATE TABLE checkout_refunds (
 tenant uuid NOT NULL,buyer uuid NOT NULL,payment uuid PRIMARY KEY REFERENCES checkout_payments(request_id),
 provider text NOT NULL, receipt_id uuid NOT NULL, cents bigint NOT NULL CHECK(cents>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 destination text CHECK(destination IN ('channel','wallet')), resolved_at timestamptz,
 UNIQUE(provider,receipt_id), FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 CHECK((destination IS NULL)=(resolved_at IS NULL))
);
CREATE INDEX refund_queue ON checkout_refunds(tenant,created_at) WHERE destination IS NULL;
ALTER TABLE checkout_refunds ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON checkout_refunds FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(destination,resolved_at) ON checkout_refunds TO accthub_runtime;

ALTER TABLE support_events ADD COLUMN category text NOT NULL DEFAULT 'other'
 CHECK(category IN ('missing','invalid','description','exchange','refund','other'));
CREATE TABLE support_credits (
 tenant uuid NOT NULL,order_id uuid NOT NULL,revision integer NOT NULL,
 actor uuid NOT NULL, cents bigint NOT NULL CHECK(cents>0),created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,order_id),FOREIGN KEY(tenant,order_id,revision) REFERENCES support_events(tenant,order_id,revision),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE support_credits ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON support_credits FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON support_credits TO accthub_runtime;
CREATE TRIGGER support_credit_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON support_credits
 FOR EACH STATEMENT EXECUTE FUNCTION freeze_support_events();
