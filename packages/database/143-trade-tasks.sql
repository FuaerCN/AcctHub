-- 由事实确定下一步处理店铺。只向直接参与方展示协议内的金额和店铺名。
CREATE VIEW trade_tasks WITH(security_barrier=true) AS
 SELECT v.tenant,x.kind,x.ref,x.opened,x.cents,x.reason,t.slug AS responsible,
 v.tenant=x.owner AS actionable,other.slug AS counterpart,
 CASE WHEN v.tenant=x.local_shop THEN x.local_order END AS purchase
 FROM (
 SELECT 'supply' AS kind,'return:'||s.id AS ref,s.requested_at AS opened,s.cents,
 'procurement' AS reason,s.supplier AS owner,s.retailer AS peer,s.tenant AS local_shop,p.id AS local_order
 FROM supply_steps s LEFT JOIN purchases p ON (p.tenant,p.buyer,p.request_id)=(s.tenant,s.buyer,s.request_id)
 WHERE s.requested_at IS NOT NULL AND s.returned IS NULL
 UNION ALL
 SELECT 'finance','transfer:'||id,submitted_at,cents,'settlement',recipient,sender,NULL,NULL
 FROM shop_settlements WHERE accepted IS NULL
 UNION ALL
 SELECT 'supply','terms:'||a.id,a.decided_at,a.cents,'terms',a.supplier,a.retailer,NULL,NULL
 FROM supply_agreements a JOIN offers o ON (o.tenant,o.sku)=(a.supplier,a.source)
 WHERE a.state='active' AND a.expires>now() AND (o.cost>a.cents OR o.variant<>a.variant OR o.warranty_days<a.warranty OR o.archived_at IS NOT NULL)
 ) x CROSS JOIN LATERAL (VALUES(x.owner,x.peer),(x.peer,x.owner)) v(tenant,partner)
 JOIN tenants t ON t.tenant=x.owner JOIN tenants other ON other.tenant=v.partner
 WHERE current_setting('accthub.tenant',true) IN ('system',v.tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='supply_steps'::regclass),'USAGE');
GRANT SELECT ON trade_tasks TO accthub_runtime;
CREATE INDEX pending_supply_returns ON supply_steps(requested_at) WHERE returned IS NULL AND requested_at IS NOT NULL;
