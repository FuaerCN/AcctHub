-- 保留敏感营销操作的经办人和公开编号，不复制券码或充值卡密。
CREATE TABLE promotion_actions(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant uuid NOT NULL,
 actor uuid NOT NULL,
 target uuid NOT NULL,
 action text NOT NULL CHECK(action IN ('enableCoupon','disableCoupon','removeCoupon','revokeVoucher')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX promotion_actions_recent ON promotion_actions(tenant,created_at DESC,id);
ALTER TABLE promotion_actions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON promotion_actions FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON promotion_actions TO accthub_runtime;
