-- 采购批次保存入库时成本。后续商品成本调整只改变存货估值，不更改采购记录。
CREATE TABLE inventory_batches (
 tenant uuid NOT NULL,
 sku uuid NOT NULL,
 id uuid NOT NULL DEFAULT gen_random_uuid(),
 actor uuid,
 source text NOT NULL CHECK(length(source)<=80),
 upstream_request uuid,
 quantity integer NOT NULL CHECK(quantity>0),
 unit_cost bigint NOT NULL CHECK(unit_cost>=0),
 acquired_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz,
 closed_at timestamptz,
 closed_by uuid,
 reason text CHECK(length(btrim(reason)) BETWEEN 1 AND 240),
 withdrawn integer CHECK(withdrawn BETWEEN 0 AND quantity),
 PRIMARY KEY(tenant,sku,id),
 UNIQUE(tenant,upstream_request),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,closed_by) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,upstream_request) REFERENCES upstream_orders(tenant,request_id),
 CHECK(expires_at IS NULL OR (actor IS NOT NULL AND expires_at>acquired_at)),
 CHECK((closed_at IS NULL)=(closed_by IS NULL) AND (closed_at IS NULL)=(reason IS NULL)
   AND (closed_at IS NULL)=(withdrawn IS NULL))
);
-- 既有库存依商品归入期初批次。日期仅代表迁移时间，不猜测历史来源和采购日。
ALTER TABLE stock_cards ADD COLUMN batch_id uuid DEFAULT '00000000-0000-0000-0000-000000000000';
ALTER TABLE stock_cards ALTER COLUMN batch_id DROP DEFAULT;
INSERT INTO inventory_batches(tenant,sku,id,quantity,unit_cost,source)
 SELECT c.tenant,c.sku,c.batch_id,count(*)::integer,o.cost,''
 FROM stock_cards c JOIN offers o USING(tenant,sku)
 GROUP BY c.tenant,c.sku,c.batch_id,o.cost;
ALTER TABLE stock_cards ADD FOREIGN KEY(tenant,sku,batch_id) REFERENCES inventory_batches(tenant,sku,id);
CREATE INDEX cards_batch ON stock_cards(tenant,sku,batch_id);
CREATE INDEX batches_recent ON inventory_batches(tenant,acquired_at DESC,id);
CREATE INDEX batches_expiry ON inventory_batches(expires_at) WHERE closed_at IS NULL AND expires_at IS NOT NULL;
CREATE INDEX supply_sales ON purchases(tenant,finished_at,sku) WHERE state='claimed';
ALTER TABLE inventory_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON inventory_batches FOR ALL TO accthub_runtime
 USING (current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK (current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(closed_at,closed_by,reason,withdrawn) ON inventory_batches TO accthub_runtime;
-- 普通下单、选号和质保补发共享可用集合，过期货即使尚未完成账务处理也不再分配。
CREATE VIEW sellable_cards WITH (security_invoker=true) AS
 SELECT c.tenant,c.sku,c.id,b.expires_at FROM stock_cards c
 LEFT JOIN inventory_batches b ON b.tenant=c.tenant AND b.sku=c.sku AND b.id=c.batch_id
 WHERE c.order_id IS NULL AND c.corrupted_at IS NULL
 AND b.closed_at IS NULL AND (b.expires_at IS NULL OR b.expires_at>statement_timestamp());
GRANT SELECT ON sellable_cards TO accthub_runtime;
ALTER TABLE offers ADD COLUMN reorder_at integer NOT NULL DEFAULT 3 CHECK(reorder_at BETWEEN 0 AND 1000000);
