ALTER TABLE offers ADD COLUMN version integer NOT NULL DEFAULT 1;
ALTER TABLE offers ADD COLUMN kind text NOT NULL DEFAULT 'license' CHECK(kind IN ('license','card'));
ALTER TABLE purchases ADD COLUMN kind text NOT NULL DEFAULT 'license' CHECK(kind IN ('license','card'));

CREATE TABLE stock_cards (
 tenant uuid NOT NULL, sku uuid NOT NULL,
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 fingerprint text NOT NULL, sealed text NOT NULL,
 order_id uuid UNIQUE REFERENCES purchases(id),
 UNIQUE(tenant,fingerprint),
 FOREIGN KEY (tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE INDEX available_cards ON stock_cards (tenant,sku,id) WHERE order_id IS NULL;

CREATE TABLE vouchers (
 tenant uuid NOT NULL, digest text NOT NULL, cents bigint NOT NULL CHECK(cents>0),
 issued_by uuid NOT NULL, issued_at timestamptz NOT NULL DEFAULT now(),
 redeemed_by uuid, redeemed_at timestamptz,
 PRIMARY KEY(tenant,digest),
 FOREIGN KEY (tenant,issued_by) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY (tenant,redeemed_by) REFERENCES accounts(tenant,buyer),
 CHECK ((redeemed_by IS NULL) = (redeemed_at IS NULL))
);
CREATE TABLE catalog_changes (
 id uuid PRIMARY KEY, tenant uuid NOT NULL, actor uuid NOT NULL, sku uuid NOT NULL,
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 before_change jsonb, after_change jsonb NOT NULL,
 FOREIGN KEY (tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY (tenant,sku) REFERENCES offers(tenant,sku)
);
