-- 渠道请求由服务端生成。相同渠道及支付金额恢复原单，晚到款不得重复履约。
CREATE TABLE checkout_payments (
 tenant uuid NOT NULL, buyer uuid NOT NULL, checkout_id uuid NOT NULL,
 request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 provider text NOT NULL CHECK(provider IN ('stripe','alipay','epay','usdt')),
 method text NOT NULL,
 cents bigint NOT NULL CHECK(cents>0),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','applied','unallocated')),
 receipt_id uuid, created_at timestamptz NOT NULL DEFAULT clock_timestamp(), received_at timestamptz,
 FOREIGN KEY(tenant,buyer,checkout_id) REFERENCES checkouts(tenant,buyer,request_id),
 UNIQUE(tenant,buyer,checkout_id,provider,method),
 UNIQUE(provider,receipt_id),
 CHECK ((received_at IS NULL)=(state='pending') AND (receipt_id IS NULL)=(state='pending'))
);
CREATE UNIQUE INDEX checkout_paid_once ON checkout_payments(tenant,buyer,checkout_id) WHERE state='applied';
CREATE INDEX checkout_unallocated ON checkout_payments(tenant,received_at) WHERE state='unallocated';
ALTER TABLE checkout_payments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON checkout_payments FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(state,receipt_id,received_at) ON checkout_payments TO accthub_runtime;
