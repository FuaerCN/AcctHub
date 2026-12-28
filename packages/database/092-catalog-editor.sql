-- 归档保留购买、库存及账务历史，不复用已退库存的卡密。
ALTER TABLE offers ADD COLUMN archived_at timestamptz,
 ADD CONSTRAINT archive_unpublished CHECK(archived_at IS NULL OR NOT published);
ALTER TABLE stock_cards ADD COLUMN removed_by uuid,
 ADD COLUMN removed_at timestamptz,
 ADD FOREIGN KEY(tenant,removed_by) REFERENCES accounts(tenant,buyer),
 ADD CHECK((removed_by IS NULL)=(removed_at IS NULL)),
 ADD CHECK(removed_at IS NULL OR (order_id IS NULL AND corrupted_at IS NULL));
CREATE OR REPLACE VIEW sellable_cards WITH (security_invoker=true) AS
 SELECT c.tenant,c.sku,c.id,b.expires_at FROM stock_cards c
 LEFT JOIN inventory_batches b ON b.tenant=c.tenant AND b.sku=c.sku AND b.id=c.batch_id
 WHERE c.order_id IS NULL AND c.corrupted_at IS NULL AND c.removed_at IS NULL
 AND b.closed_at IS NULL AND (b.expires_at IS NULL OR b.expires_at>statement_timestamp());
