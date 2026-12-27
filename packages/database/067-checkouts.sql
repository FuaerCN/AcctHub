-- 未收款时仅占用一件库存和券名额，不生成预收或收入凭证。
CREATE TABLE checkouts (
 tenant uuid NOT NULL,
 buyer uuid NOT NULL,
 request_id uuid NOT NULL,
 sku uuid NOT NULL,
 title text NOT NULL,
 kind text NOT NULL CHECK(kind IN ('card','license')),
 price bigint NOT NULL CHECK(price > 0),
 cost bigint NOT NULL CHECK(cost BETWEEN 0 AND price),
 discount bigint NOT NULL CHECK(discount>=0),
 coupon text,
 promo_cents bigint NOT NULL CHECK(promo_cents>=0 AND promo_cents<price),
 warranty_days integer NOT NULL CHECK(warranty_days BETWEEN 0 AND 3650),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','paid','cancelled','expired')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '15 minutes',
 closed_at timestamptz,
 order_id uuid UNIQUE REFERENCES purchases(id),
 PRIMARY KEY(tenant,buyer,request_id),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 CHECK ((state='pending')=(closed_at IS NULL)),
 CHECK ((state='paid')=(order_id IS NOT NULL))
);
CREATE UNIQUE INDEX checkout_open ON checkouts(tenant,buyer) WHERE state='pending';
CREATE INDEX checkout_due ON checkouts(expires_at) WHERE state='pending';
CREATE INDEX checkout_item ON checkouts(tenant,sku) WHERE state='pending';
CREATE TRIGGER checkout_open_guard BEFORE INSERT ON checkouts FOR EACH ROW EXECUTE FUNCTION require_trading();
ALTER TABLE checkouts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON checkouts FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(state,closed_at,order_id) ON checkouts TO accthub_runtime;
