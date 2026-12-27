ALTER TABLE upstream_orders ADD COLUMN routed boolean NOT NULL DEFAULT false;
-- 同一商品有在途采购时必须先核对结果，防止换来源后重复扣款。
CREATE UNIQUE INDEX upstream_unsettled ON upstream_orders(tenant,sku)
 WHERE state IN ('unknown','review');
