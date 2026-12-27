-- 订单总价保持为券后金额，消费金仅用于普通零售并且至少保留一分现金。
ALTER TABLE purchases ADD COLUMN promo_cents bigint NOT NULL DEFAULT 0,
 ADD CHECK(promo_cents=0 OR (promo_cents>0 AND promo_cents<price AND price-promo_cents>=cost
 AND channel='store' AND group_id IS NULL AND bundle_id IS NULL));
CREATE TABLE credit_rates(
 tenant uuid NOT NULL,version integer NOT NULL CHECK(version>0),
 actor uuid NOT NULL,bps integer NOT NULL CHECK(bps BETWEEN 0 AND 10000),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version),FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE credit_plans(
 tenant uuid NOT NULL,order_id uuid NOT NULL,inviter uuid NOT NULL,
 version integer NOT NULL,cents bigint NOT NULL CHECK(cents>0),
 PRIMARY KEY(tenant,order_id),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
 FOREIGN KEY(tenant,inviter) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,version) REFERENCES credit_rates(tenant,version)
);
CREATE TRIGGER immutable_credit_rates BEFORE UPDATE OR DELETE OR TRUNCATE ON credit_rates
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER immutable_credit_plans BEFORE UPDATE OR DELETE OR TRUNCATE ON credit_plans
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
GRANT SELECT,INSERT ON credit_rates,credit_plans TO accthub_runtime;
