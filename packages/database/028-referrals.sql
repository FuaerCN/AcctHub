ALTER TABLE accounts ADD COLUMN invite_code uuid NOT NULL UNIQUE DEFAULT gen_random_uuid();

CREATE TABLE referral_rates (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant uuid NOT NULL,
  owner_id uuid NOT NULL,
  bps integer NOT NULL CHECK (bps BETWEEN 0 AND 10000),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  FOREIGN KEY(tenant,owner_id) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX referral_rate_latest ON referral_rates(tenant,id DESC);

-- 注册来源独立留存，后续管理调整不改写历史。
CREATE TABLE referrals (
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  inviter uuid NOT NULL,
  bps integer NOT NULL CHECK (bps BETWEEN 0 AND 10000),
  registered_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY(tenant,buyer),
  FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
  FOREIGN KEY(tenant,inviter) REFERENCES accounts(tenant,buyer),
  CHECK(buyer <> inviter)
);
CREATE INDEX referrals_by_owner ON referrals(tenant,inviter);
GRANT SELECT,INSERT ON referrals,referral_rates TO accthub_runtime;
