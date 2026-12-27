CREATE TABLE bundles (
 tenant uuid NOT NULL, sku uuid NOT NULL DEFAULT gen_random_uuid(),
 title text NOT NULL CHECK(length(title) BETWEEN 1 AND 160),
 price bigint NOT NULL CHECK(price>0), created_by uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant,sku),
 FOREIGN KEY (tenant,created_by) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE bundle_items (
 tenant uuid NOT NULL, bundle_sku uuid NOT NULL, sku uuid NOT NULL,
 PRIMARY KEY (tenant,bundle_sku,sku),
 FOREIGN KEY (tenant,bundle_sku) REFERENCES bundles(tenant,sku),
 FOREIGN KEY (tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE TABLE bundle_sales (
 tenant uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 buyer uuid NOT NULL, bundle_sku uuid NOT NULL, request_id uuid NOT NULL,
 price bigint NOT NULL CHECK(price>0), created_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY (tenant,id), UNIQUE (tenant,id,buyer), UNIQUE (tenant,buyer,request_id),
 FOREIGN KEY (tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY (tenant,bundle_sku) REFERENCES bundles(tenant,sku)
);
ALTER TABLE purchases ADD COLUMN bundle_id uuid,
 ADD CHECK (bundle_id IS NULL OR (channel='store' AND group_id IS NULL AND coupon IS NULL)),
 ADD FOREIGN KEY (tenant,bundle_id,buyer) REFERENCES bundle_sales(tenant,id,buyer);
CREATE UNIQUE INDEX bundle_orders ON purchases(tenant,bundle_id,sku) WHERE bundle_id IS NOT NULL;

-- 组合销售只有全部子单领取并与套餐清单、成交金额一致才允许提交。
CREATE FUNCTION check_bundle_sale() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (SELECT array_agg(sku ORDER BY sku) FROM purchases WHERE tenant=NEW.tenant AND bundle_id=NEW.id)
   IS DISTINCT FROM (SELECT array_agg(sku ORDER BY sku) FROM bundle_items WHERE tenant=NEW.tenant AND bundle_sku=NEW.bundle_sku)
   OR (SELECT sum(price) FROM purchases WHERE tenant=NEW.tenant AND bundle_id=NEW.id AND state='claimed') IS DISTINCT FROM NEW.price
 THEN RAISE EXCEPTION '套餐明细与实付金额不一致'; END IF;
 RETURN NULL;
END $$;
CREATE CONSTRAINT TRIGGER complete_bundle AFTER INSERT ON bundle_sales
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_bundle_sale();
