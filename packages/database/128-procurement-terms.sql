-- 保存发单时的交付规格。无快照的在途单须人工核对，不能从现有商品推断历史约定。
ALTER TABLE upstream_orders ADD COLUMN fulfillment jsonb;
CREATE INDEX upstream_origin_receipt ON upstream_orders(tenant,origin,remote_id) WHERE remote_id IS NOT NULL;
