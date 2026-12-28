-- 代理在父店授权供货关系，分店只能查看本店供货状态，不能增加或修改授权。
CREATE TABLE consignment_offers (
 tenant uuid NOT NULL, sku uuid NOT NULL, parent uuid NOT NULL, agent uuid NOT NULL,
 source uuid NOT NULL, cents bigint NOT NULL CHECK(cents>0),
 PRIMARY KEY(tenant,sku), FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(parent,agent) REFERENCES branches(parent,agent),
 FOREIGN KEY(parent,source) REFERENCES offers(tenant,sku)
);
CREATE TABLE consignment_orders (
 tenant uuid NOT NULL, order_id uuid NOT NULL, sku uuid NOT NULL,
 supplier_order uuid UNIQUE, PRIMARY KEY(tenant,order_id),
 FOREIGN KEY(tenant,sku) REFERENCES consignment_offers(tenant,sku),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
ALTER TABLE consignment_offers ENABLE ROW LEVEL SECURITY;
ALTER TABLE consignment_orders ENABLE ROW LEVEL SECURITY;
CREATE POLICY supply_read ON consignment_offers FOR SELECT TO accthub_runtime USING (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY supply_create ON consignment_offers FOR INSERT TO accthub_runtime WITH CHECK(current_setting('accthub.tenant',true)='system');
CREATE POLICY funding_read ON consignment_orders FOR SELECT TO accthub_runtime USING (current_setting('accthub.tenant',true) IN ('system',tenant::text));
CREATE POLICY funding_write ON consignment_orders FOR ALL TO accthub_runtime USING(current_setting('accthub.tenant',true)='system') WITH CHECK(current_setting('accthub.tenant',true)='system');
GRANT SELECT,INSERT ON consignment_offers,consignment_orders TO accthub_runtime;
GRANT UPDATE(supplier_order) ON consignment_orders TO accthub_runtime;
