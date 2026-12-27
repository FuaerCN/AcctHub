-- 唯一团号同时用作每位参团人的购买请求号。只有失败退款或成功领取两种出口。
CREATE TABLE group_sales (
 tenant uuid NOT NULL,
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 sku uuid NOT NULL,
 price bigint NOT NULL CHECK (price>0),
 goal integer NOT NULL CHECK (goal BETWEEN 2 AND 50),
 deadline timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','formed','expired')),
 organizer uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 retry_at timestamptz,
 PRIMARY KEY (tenant,id),
 UNIQUE (tenant,id,sku,price),
 FOREIGN KEY (tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY (tenant,organizer) REFERENCES accounts(tenant,buyer)
);
CREATE INDEX group_due ON group_sales(deadline,id) WHERE state='open';
CREATE INDEX group_by_tenant ON group_sales(tenant,state,deadline);
ALTER TABLE purchases ADD COLUMN group_id uuid,
 ADD CHECK(group_id IS NULL OR (channel='store' AND coupon IS NULL AND group_id=request_id)),
 ADD FOREIGN KEY (tenant,group_id,sku,price) REFERENCES group_sales(tenant,id,sku,price);
CREATE UNIQUE INDEX group_members ON purchases(tenant,group_id,buyer) WHERE group_id IS NOT NULL;
