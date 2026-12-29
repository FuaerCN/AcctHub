-- 预检、成交和对账共用同一舍入规则。先算累计额再取差，最后一行自然补齐尾差。
CREATE FUNCTION fee_share(fee numeric,total numeric,cumulative numeric,amount numeric) RETURNS numeric
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
 SELECT div(fee*cumulative,total)-div(fee*(cumulative-amount),total)
$$;
REVOKE ALL ON FUNCTION fee_share(numeric,numeric,numeric,numeric) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION fee_share(numeric,numeric,numeric,numeric) TO accthub_runtime;

CREATE OR REPLACE VIEW payment_parts WITH(security_invoker=true) AS
 SELECT x.tenant,x.buyer,h.request_id AS checkout_id,x.request_id,x.provider,x.method,x.state,x.receipt_id,x.received_at,x.created_at,
 CASE WHEN h.cart_head IS NULL THEN x.cents ELSE h.price END AS cents,
 CASE WHEN h.cart_head IS NULL THEN x.estimated_fee ELSE
 fee_share(x.estimated_fee,x.cents,sum(h.price) OVER w,h.price) END AS estimated_fee,
 CASE WHEN h.cart_head IS NULL THEN x.cents ELSE sum(h.price) OVER w END AS cumulative,x.cents AS total,x.checkout_id AS head
 FROM checkout_payments x JOIN checkouts h ON h.tenant=x.tenant AND h.buyer=x.buyer AND coalesce(h.cart_head,h.request_id)=x.checkout_id
 WINDOW w AS (PARTITION BY x.request_id ORDER BY h.sku);
