-- 每级为一次性增量费用，只能主动逐级开通。旧版本保留已购权益。
CREATE TABLE tier_configs (
 tenant uuid NOT NULL,level integer NOT NULL CHECK(level BETWEEN 1 AND 3),
 version integer NOT NULL CHECK(version>0),actor uuid NOT NULL,
 enabled boolean NOT NULL,cents bigint NOT NULL CHECK(cents BETWEEN 1 AND 99999999),
 bps integer NOT NULL CHECK(bps BETWEEN 0 AND 10000),
 discount_bps integer NOT NULL CHECK(discount_bps BETWEEN 0 AND 10000),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,level,version),
 UNIQUE(tenant,level,version,cents,bps,discount_bps,enabled),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE tier_upgrades(
 tenant uuid NOT NULL,buyer uuid NOT NULL,request_id uuid NOT NULL,
 level integer NOT NULL,version integer NOT NULL,cents bigint NOT NULL,
 parent uuid CHECK(parent<>buyer),bps integer NOT NULL,discount_bps integer NOT NULL,
 enabled boolean GENERATED ALWAYS AS (true) STORED,
 reward bigint GENERATED ALWAYS AS (CASE WHEN parent IS NULL THEN 0 ELSE cents*bps/10000 END) STORED,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,level), UNIQUE(tenant,request_id),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,parent) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,level,version,cents,bps,discount_bps,enabled)
 REFERENCES tier_configs(tenant,level,version,cents,bps,discount_bps,enabled)
);
CREATE TRIGGER immutable_tier_configs BEFORE UPDATE OR DELETE OR TRUNCATE ON tier_configs
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER immutable_tier_upgrades BEFORE UPDATE OR DELETE OR TRUNCATE ON tier_upgrades
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
CREATE TRIGGER tier_trading BEFORE INSERT ON tier_upgrades FOR EACH ROW EXECUTE FUNCTION require_trading();
GRANT SELECT,INSERT ON tier_configs,tier_upgrades TO accthub_runtime;

-- 人工让利与已经获得的等级权益取较高值。配置更新不会减少已购权益。
CREATE FUNCTION effective_discount(t uuid,b uuid) RETURNS integer LANGUAGE sql STABLE AS $$
 SELECT greatest(0,
 (SELECT bps FROM reseller_rates WHERE tenant=t AND buyer=b ORDER BY version DESC LIMIT 1),
 (SELECT max(discount_bps) FROM tier_upgrades WHERE tenant=t AND buyer=b))
$$;
CREATE OR REPLACE FUNCTION resale_price(t uuid,b uuid,retail bigint,cost bigint) RETURNS bigint
 LANGUAGE sql STABLE AS $$
 SELECT greatest(1,retail-floor(greatest(0,retail-cost)::numeric*effective_discount(t,b)/10000))::bigint
$$;
