-- 只公开本店订单承担的费用及已退采购成本，不泄露上级规则或其他店铺。
CREATE VIEW order_charges WITH (security_barrier=true) AS
 SELECT p.tenant,p.id,coalesce(f.cents,0) AS fee,
 p.price-p.promo_cents-p.cost-coalesce(f.cents,0) AS margin,
 CASE WHEN f.state='earned' THEN f.cents-coalesce((SELECT sum(r.cents) FROM partial_fee_returns r WHERE r.fee=f.id),0) ELSE 0 END AS net_fee,
 'partnership:rebate:'||s.id AS rebate
 FROM purchases p
 LEFT JOIN shop_fees f ON f.branch=p.tenant AND f.buyer=p.buyer AND f.request_id=p.request_id
 LEFT JOIN supply_steps s ON s.tenant=p.tenant AND s.retailer=p.tenant AND s.buyer=p.buyer AND s.request_id=p.request_id AND s.returned
 WHERE current_setting('accthub.tenant',true) IN ('system',p.tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='shop_fees'::regclass),'USAGE');
GRANT SELECT ON order_charges TO accthub_runtime;
