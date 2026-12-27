-- 专属销售规则以替换而非原地改价的方式保存，旧请求仍按原交易凭据回读。
ALTER TABLE offers ADD COLUMN restricted boolean NOT NULL DEFAULT false;
CREATE TABLE pricing_rules (
 tenant uuid NOT NULL, sku uuid NOT NULL, id uuid NOT NULL DEFAULT gen_random_uuid(),
 mode text NOT NULL CHECK(mode IN ('flash','bulk','secret','pick')),
 owner_id uuid NOT NULL,
 starts timestamptz, ends timestamptz, quota integer, flash_price bigint,
 tiers jsonb, token_digest text,
 created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz,
 PRIMARY KEY(tenant,id),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY(tenant,owner_id) REFERENCES accounts(tenant,buyer),
 CHECK ((mode='secret') = (token_digest IS NOT NULL)),
 CHECK ((mode='bulk') = (tiers IS NOT NULL)),
 CHECK (mode <> 'flash' OR (starts IS NOT NULL AND ends IS NOT NULL AND ends>starts AND quota IS NOT NULL AND quota>0 AND flash_price IS NOT NULL AND flash_price>0))
);
CREATE UNIQUE INDEX active_pricing ON pricing_rules(tenant,sku) WHERE retired_at IS NULL;
CREATE UNIQUE INDEX pricing_pass ON pricing_rules(tenant,token_digest) WHERE mode='secret' AND retired_at IS NULL;

CREATE TABLE pricing_sales (
 tenant uuid NOT NULL,buyer uuid NOT NULL,request_id uuid NOT NULL,
 rule_id uuid NOT NULL,quantity integer NOT NULL CHECK(quantity BETWEEN 1 AND 20),
 total bigint NOT NULL CHECK(total>0),selection bigint,orders uuid[] NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,request_id),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,rule_id) REFERENCES pricing_rules(tenant,id),
 CHECK(cardinality(orders)=quantity)
);
CREATE INDEX pricing_quota ON pricing_sales(tenant,rule_id,buyer);
GRANT SELECT,INSERT,UPDATE ON pricing_rules TO accthub_runtime;
GRANT SELECT,INSERT ON pricing_sales TO accthub_runtime;
