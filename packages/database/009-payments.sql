-- 绑定主平台收款环境。仅已确认入账的记录拥有渠道支付凭据。
CREATE TABLE topups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  request_id uuid NOT NULL,
  cents bigint NOT NULL CHECK (cents BETWEEN 500 AND 99999999),
  live boolean NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  state text NOT NULL DEFAULT 'unknown' CHECK (state IN ('unknown','pending','expired','paid')),
  session_id text UNIQUE,
  payment_id text UNIQUE,
  paid_at timestamptz,
  UNIQUE(tenant,buyer,request_id),
  FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer),
  CHECK ((payment_id IS NOT NULL) = (state='paid')),
  CHECK ((paid_at IS NOT NULL) = (state='paid')),
  CHECK (session_id IS NOT NULL OR state='unknown')
);
CREATE INDEX topup_history ON topups(tenant,buyer,created_at DESC);
