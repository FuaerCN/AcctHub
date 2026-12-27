CREATE TABLE coupons (
 tenant uuid NOT NULL, code text NOT NULL, cents bigint NOT NULL CHECK(cents>0),
 issued_by uuid NOT NULL, expires_at timestamptz NOT NULL,
 quota integer NOT NULL CHECK(quota>0), remaining integer NOT NULL CHECK(remaining BETWEEN 0 AND quota),
 PRIMARY KEY(tenant,code),
 FOREIGN KEY(tenant,issued_by) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE purchases ADD COLUMN coupon text, ADD COLUMN discount bigint NOT NULL DEFAULT 0,
 ADD CHECK((coupon IS NULL AND discount=0) OR (coupon IS NOT NULL AND discount>0)),
 ADD FOREIGN KEY(tenant,coupon) REFERENCES coupons(tenant,code);
CREATE UNIQUE INDEX coupon_once ON purchases(tenant,buyer,coupon) WHERE coupon IS NOT NULL AND state <> 'refunded';
