ALTER TABLE tenants
 ADD COLUMN brand text NOT NULL DEFAULT '' CHECK(length(brand)<=80),
 ADD COLUMN announcement text NOT NULL DEFAULT '' CHECK(length(announcement)<=1200),
 ADD COLUMN site_version integer NOT NULL DEFAULT 1;
ALTER TABLE offers
 ADD COLUMN published boolean NOT NULL DEFAULT true,
 ADD COLUMN description text NOT NULL DEFAULT '' CHECK(length(description)<=2000),
 ADD COLUMN category text NOT NULL DEFAULT '' CHECK(length(category)<=50);
CREATE INDEX visible_offers ON offers(tenant,category,title,sku) WHERE published;
CREATE TABLE site_changes (
 tenant uuid NOT NULL,
 actor uuid NOT NULL,
 sku uuid,
 before_change jsonb NOT NULL,
 after_change jsonb NOT NULL,
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY (tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY (tenant,sku) REFERENCES offers(tenant,sku)
);
