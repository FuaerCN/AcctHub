-- 无商户依据的存量记录禁止自动认领。
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM topups) THEN
  RAISE EXCEPTION '存在商户未核实的 Stripe 充值记录，请先核实归属';
 END IF;
END $$;
CREATE TABLE stripe_merchants(
 tenant uuid PRIMARY KEY REFERENCES tenants(tenant),
 merchant text NOT NULL UNIQUE CHECK (merchant ~ '^acct_[A-Za-z0-9]+$'),
 UNIQUE (tenant,merchant)
);
GRANT SELECT,INSERT ON stripe_merchants TO accthub_runtime;
ALTER TABLE topups ADD COLUMN merchant text NOT NULL,
 ADD FOREIGN KEY (tenant,merchant) REFERENCES stripe_merchants(tenant,merchant),
 ADD UNIQUE (tenant,id,merchant);
CREATE FUNCTION bind_stripe_merchant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO stripe_merchants(tenant,merchant) VALUES(NEW.tenant,NEW.merchant)
 ON CONFLICT DO NOTHING;
 IF NOT EXISTS (SELECT 1 FROM stripe_merchants WHERE tenant=NEW.tenant AND merchant=NEW.merchant)
 THEN RAISE EXCEPTION 'Stripe 商户归属不一致' USING ERRCODE='23505'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER stripe_binding BEFORE INSERT ON topups FOR EACH ROW EXECUTE FUNCTION bind_stripe_merchant();
REVOKE UPDATE ON topups FROM accthub_runtime;
GRANT UPDATE(state,session_id,payment_id,paid_at,next_check,attempts,review_needed) ON topups TO accthub_runtime;
ALTER TABLE stripe_returns ADD COLUMN merchant text NOT NULL,
 ADD FOREIGN KEY (tenant,topup,merchant) REFERENCES topups(tenant,id,merchant);
DROP INDEX stripe_returns_due;
DROP INDEX topups_due;
CREATE INDEX stripe_returns_due ON stripe_returns(tenant,merchant,live,next_check,topup) WHERE resolved_at IS NULL;
CREATE INDEX topups_due ON topups(tenant,merchant,live,next_check,id) WHERE state IN ('unknown','pending') AND NOT review_needed;
