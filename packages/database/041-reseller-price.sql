-- 按毛利让利，单张向下取整让利额。成本相同或高于售价时不允许产生额外亏损。
CREATE TABLE reseller_rates(
 tenant uuid NOT NULL, buyer uuid NOT NULL, version integer NOT NULL,
 actor uuid NOT NULL, bps integer NOT NULL CHECK(bps BETWEEN 0 AND 10000),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,version), CHECK(actor<>buyer),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON reseller_rates TO accthub_runtime;
CREATE FUNCTION resale_price(t uuid,b uuid,retail bigint,cost bigint) RETURNS bigint
 LANGUAGE sql STABLE AS $$
   SELECT greatest(1,retail-floor(greatest(0,retail-cost)::numeric *
     coalesce((SELECT bps FROM reseller_rates WHERE tenant=t AND buyer=b ORDER BY version DESC LIMIT 1),0)/10000))::bigint
$$;
