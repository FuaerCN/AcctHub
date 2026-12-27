ALTER TABLE offers ADD COLUMN member_bps integer NOT NULL DEFAULT 0 CHECK(member_bps BETWEEN 0 AND 10000);
-- 会员价仅适用于普通零售，不参与拼团、组合及专属活动的价格计算。
CREATE FUNCTION retail_price(t uuid,b uuid,retail bigint,cost bigint,bps integer) RETURNS bigint
 LANGUAGE sql STABLE AS $$
 SELECT CASE WHEN bps>0 AND EXISTS (SELECT FROM accounts WHERE tenant=t AND buyer=b AND password_hash<>'guest')
   THEN greatest(1,retail-floor(greatest(0,retail-cost)::numeric*bps/10000))::bigint ELSE retail END
$$;
