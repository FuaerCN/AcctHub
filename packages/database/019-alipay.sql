CREATE TABLE alipay_topups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  request_id uuid NOT NULL,
  app_id text NOT NULL,
  seller_id text NOT NULL,
  cents bigint NOT NULL CHECK(cents BETWEEN 1 AND 99999999),
  state text NOT NULL DEFAULT 'unknown' CHECK(state IN ('unknown','pending','paid','closed')),
  qr text,
  trade_no text UNIQUE,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
  UNIQUE(tenant,buyer,request_id),
  CHECK((state='paid')=(paid_at IS NOT NULL)),
  CHECK((state='paid')=(trade_no IS NOT NULL)),
  CHECK(state<>'pending' OR qr IS NOT NULL)
);
CREATE INDEX alipay_topup_history ON alipay_topups(tenant,buyer,created_at DESC);
