-- 规格仅用于目录展示。交易仍逐个使用既有 SKU 和库存。
ALTER TABLE offers
 ADD COLUMN family text NOT NULL DEFAULT '' CHECK(length(family)<=60),
 ADD COLUMN variant text NOT NULL DEFAULT '' CHECK(length(variant)<=50),
 ADD COLUMN priority integer NOT NULL DEFAULT 100 CHECK(priority BETWEEN 0 AND 9999),
 ADD COLUMN featured boolean NOT NULL DEFAULT false,
 ADD CHECK ((btrim(family)='')=(btrim(variant)=''));
CREATE UNIQUE INDEX offer_variant ON offers(tenant,family,lower(variant)) WHERE family<>'';
CREATE INDEX offer_display ON offers(tenant,featured DESC,priority,title,sku)
 WHERE published AND NOT restricted;
