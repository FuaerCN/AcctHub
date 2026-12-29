-- 同一预采购可以按原到期时间分成多批，首批标识与收货凭证一致。
ALTER TABLE inventory_batches ADD COLUMN transfer_id uuid;
CREATE INDEX batches_by_transfer ON inventory_batches(tenant,transfer_id) WHERE transfer_id IS NOT NULL;
-- 店铺独立迁出保留批次分组，不依赖原供货店的收货凭证表。
ALTER TABLE inventory_batches DROP CONSTRAINT inventory_batches_check1,
 ADD CONSTRAINT batch_expiration CHECK(expires_at IS NULL OR ((actor IS NOT NULL OR transfer_id IS NOT NULL) AND expires_at>acquired_at));
