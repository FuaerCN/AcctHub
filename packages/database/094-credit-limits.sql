-- 门槛按券后订单金额计算，奖励按毛利计算，零上限表示不封顶。
ALTER TABLE credit_rates
 ADD COLUMN minimum_cents bigint NOT NULL DEFAULT 0 CHECK(minimum_cents >= 0),
 ADD COLUMN maximum_cents bigint NOT NULL DEFAULT 0 CHECK(maximum_cents >= 0),
 ADD COLUMN enabled boolean NOT NULL DEFAULT true;
