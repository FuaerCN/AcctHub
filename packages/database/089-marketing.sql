-- 券码和卡密使用独立公开编号，停用或撤销不删除已入账的业务事实。
ALTER TABLE coupons
 ADD COLUMN id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
 ADD COLUMN label text NOT NULL DEFAULT '' CHECK(length(label)<=100),
 ALTER COLUMN cents DROP NOT NULL,
 ADD COLUMN percent_bps integer CHECK(percent_bps BETWEEN 1 AND 9999),
 ADD CHECK((cents IS NULL)=(percent_bps IS NOT NULL)),
 ADD COLUMN minimum_cents bigint NOT NULL DEFAULT 0 CHECK(minimum_cents>=0),
 ADD COLUMN unlimited boolean NOT NULL DEFAULT false,
 ADD COLUMN active boolean NOT NULL DEFAULT true,
 ADD COLUMN removed_at timestamptz,
 ADD COLUMN created_at timestamptz,
 ADD COLUMN revision integer NOT NULL DEFAULT 0 CHECK(revision>=0),
 ADD CHECK(removed_at IS NULL OR NOT active);
ALTER TABLE coupons ALTER COLUMN created_at SET DEFAULT clock_timestamp();
ALTER TABLE vouchers
 ADD COLUMN id uuid UNIQUE NOT NULL DEFAULT gen_random_uuid(),
 ADD COLUMN batch_note text NOT NULL DEFAULT '' CHECK(length(batch_note)<=160),
 ADD COLUMN hint text NOT NULL DEFAULT '' CHECK(length(hint)<=20),
 ADD COLUMN revoked_at timestamptz,
 ADD CHECK(revoked_at IS NULL OR redeemed_at IS NULL);
CREATE INDEX voucher_list ON vouchers(tenant,issued_at DESC,id) WHERE revoked_at IS NULL;
