-- 单一人民币收款商户，订单固化渠道和网关归属，交易号只允许一次入账。
CREATE TABLE epay_topups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  request_id uuid NOT NULL,
  origin text NOT NULL,
  pid text NOT NULL,
  channel text NOT NULL CHECK(channel IN ('alipay','wxpay')),
  cents bigint NOT NULL CHECK(cents BETWEEN 1 AND 99999999),
  state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','paid')),
  trade_no text,
  paid_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
  UNIQUE(tenant,buyer,request_id),
  UNIQUE(origin,trade_no),
  CHECK((state='paid')=(paid_at IS NOT NULL)),
  CHECK((state='paid')=(trade_no IS NOT NULL))
);
CREATE INDEX epay_history ON epay_topups(tenant,buyer,created_at DESC);
GRANT SELECT, INSERT, UPDATE(state,trade_no,paid_at) ON epay_topups TO accthub_runtime;
