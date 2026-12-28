-- 代理签署的总件数独立于分店后续增补库存。
ALTER TABLE consignment_offers ADD COLUMN max_units integer NOT NULL DEFAULT 1 CHECK(max_units BETWEEN 1 AND 10000);
CREATE INDEX consignment_usage ON consignment_orders(tenant,sku);
