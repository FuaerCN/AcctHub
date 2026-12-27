-- 交易入口与紧急开关以租户行作为共同锁。历史订单的退款、领取和来款通知保持可用。
ALTER TABLE tenants ADD COLUMN paused boolean NOT NULL DEFAULT false;
ALTER TABLE tenants ADD COLUMN pause_version integer NOT NULL DEFAULT 0;
CREATE TABLE pause_log (
 tenant uuid NOT NULL, version integer NOT NULL, buyer uuid NOT NULL, paused boolean NOT NULL,
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 240),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON pause_log TO accthub_runtime;
CREATE FUNCTION require_trading() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (SELECT paused FROM tenants WHERE tenant=NEW.tenant FOR SHARE) THEN
   RAISE EXCEPTION '交易暂停' USING ERRCODE='23514', CONSTRAINT='trading_paused';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER purchase_open BEFORE INSERT ON purchases FOR EACH ROW EXECUTE FUNCTION require_trading();
CREATE TRIGGER procurement_open BEFORE INSERT ON upstream_orders FOR EACH ROW EXECUTE FUNCTION require_trading();
CREATE TRIGGER withdrawal_open BEFORE INSERT OR UPDATE ON withdrawals FOR EACH ROW
 WHEN (NEW.state IN ('pending','approved')) EXECUTE FUNCTION require_trading();
