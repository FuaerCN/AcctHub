-- 预留与供货采购一一对应。历史订单原样保留，旧待付代销单须重新结算。
ALTER TABLE checkouts ADD COLUMN supply_order uuid UNIQUE REFERENCES purchases(id);
