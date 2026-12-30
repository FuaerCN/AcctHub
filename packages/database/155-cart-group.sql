-- 分店买家只需知道哪些商品能合并。组标识取本次选品中一件商品的编号，不返回商户资料。
CREATE FUNCTION cart_merchant_groups(shop uuid, products uuid[])
RETURNS TABLE(sku uuid, bucket uuid) LANGUAGE sql STABLE SECURITY DEFINER
SET search_path=pg_catalog,public,pg_temp AS $$
 SELECT o.sku, first_value(o.sku) OVER (PARTITION BY r.tenant,r.merchant,r.providers ORDER BY o.sku)
 FROM offers o
 LEFT JOIN LATERAL (
   SELECT c.tenant,c.merchant,c.providers FROM collection_rules c
   WHERE c.branch=shop AND NOT c.inherit AND (c.sku=o.sku OR c.sku IS NULL)
   ORDER BY c.sku NULLS LAST LIMIT 1
 ) r ON true
 WHERE current_setting('accthub.tenant',true) IN ('system',shop::text)
 AND cardinality(products) BETWEEN 1 AND 50 AND o.tenant=shop AND o.sku=ANY(products)
 AND o.published AND NOT o.restricted AND o.price>=o.cost
$$;
REVOKE ALL ON FUNCTION cart_merchant_groups(uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cart_merchant_groups(uuid,uuid[]) TO accthub_runtime;
