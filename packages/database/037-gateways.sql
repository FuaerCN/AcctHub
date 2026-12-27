-- 商户归属不可凭历史字段推定。
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM alipay_topups) OR EXISTS (SELECT 1 FROM epay_topups) THEN
  RAISE EXCEPTION '存在商户未核实的支付宝或易支付充值记录，请先核实归属';
 END IF;
END $$;
ALTER TABLE alipay_topups ADD COLUMN merchant text NOT NULL;
ALTER TABLE epay_topups ADD COLUMN merchant text NOT NULL;
REVOKE UPDATE ON alipay_topups FROM accthub_runtime;
GRANT UPDATE(state,trade_no,paid_at,qr) ON alipay_topups TO accthub_runtime;

-- 收款路由首次使用即固化，同一编号不得转让给其他租户或主体。
CREATE TABLE gateway_merchants (
 provider text NOT NULL CHECK(provider IN ('alipay','epay')),
 merchant text NOT NULL CHECK(merchant ~ '^[a-z0-9][a-z0-9-]{0,47}$'),
 tenant uuid NOT NULL REFERENCES tenants(tenant),
 platform text NOT NULL,
 payee text NOT NULL,
 PRIMARY KEY(provider,merchant),
 UNIQUE(provider,platform,payee)
);
GRANT SELECT,INSERT ON gateway_merchants TO accthub_runtime;
CREATE FUNCTION bind_gateway() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE platform_id text; payee_id text;
BEGIN
 IF TG_ARGV[0]='alipay' THEN
   platform_id:=NEW.app_id;
   payee_id:=NEW.seller_id;
 ELSE
   platform_id:=NEW.origin;
   payee_id:=NEW.pid;
 END IF;
 INSERT INTO gateway_merchants VALUES(TG_ARGV[0],NEW.merchant,NEW.tenant,platform_id,payee_id)
 ON CONFLICT DO NOTHING;
 IF NOT EXISTS(SELECT FROM gateway_merchants WHERE provider=TG_ARGV[0] AND merchant=NEW.merchant
   AND tenant=NEW.tenant AND platform=platform_id AND payee=payee_id) THEN
   RAISE EXCEPTION '商户绑定不一致' USING ERRCODE='23505',CONSTRAINT='gateway_merchant_changed';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER alipay_binding BEFORE INSERT ON alipay_topups FOR EACH ROW EXECUTE FUNCTION bind_gateway('alipay');
CREATE TRIGGER epay_binding BEFORE INSERT ON epay_topups FOR EACH ROW EXECUTE FUNCTION bind_gateway('epay');
