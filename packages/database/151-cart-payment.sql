-- 一笔外部收款对应多行锁价预留。只有首行可发起支付，退款按各行实付计算。
ALTER TABLE checkouts ADD COLUMN cart_head uuid,
 ADD FOREIGN KEY(tenant,buyer,cart_head) REFERENCES checkouts(tenant,buyer,request_id) DEFERRABLE INITIALLY DEFERRED,
 ADD CHECK(cart_head IS NULL OR (instant AND coupon IS NULL AND promo_cents=0 AND supply_order IS NULL));
DROP INDEX checkout_open;
CREATE UNIQUE INDEX checkout_open ON checkouts(tenant,buyer) WHERE state='pending' AND (cart_head IS NULL OR cart_head=request_id);
CREATE INDEX checkout_cart ON checkouts(tenant,buyer,cart_head) WHERE cart_head IS NOT NULL;
CREATE VIEW payment_parts WITH(security_invoker=true) AS
 SELECT x.tenant,x.buyer,h.request_id AS checkout_id,x.request_id,x.provider,x.method,x.state,x.receipt_id,x.received_at,x.created_at,
 CASE WHEN h.cart_head IS NULL THEN x.cents ELSE h.price END AS cents,
 CASE WHEN h.cart_head IS NULL THEN x.estimated_fee ELSE
 div(x.estimated_fee*sum(h.price) OVER w,x.cents)-div(x.estimated_fee*(sum(h.price) OVER w-h.price),x.cents) END AS estimated_fee,
 CASE WHEN h.cart_head IS NULL THEN x.cents ELSE sum(h.price) OVER w END AS cumulative,x.cents AS total,x.checkout_id AS head
 FROM checkout_payments x JOIN checkouts h ON h.tenant=x.tenant AND h.buyer=x.buyer AND coalesce(h.cart_head,h.request_id)=x.checkout_id
 WINDOW w AS (PARTITION BY x.request_id ORDER BY h.sku);
GRANT SELECT ON payment_parts TO accthub_runtime;
CREATE OR REPLACE FUNCTION receive_checkout_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state <> 'pending' OR NEW.state='pending' THEN RAISE EXCEPTION '来款已经分配'; END IF;
 IF NEW.state='applied' AND NOT EXISTS(
   SELECT FROM checkouts c WHERE c.tenant=NEW.tenant AND c.buyer=NEW.buyer
   AND coalesce(c.cart_head,c.request_id)=NEW.checkout_id
   GROUP BY c.cart_head HAVING bool_and(c.state='paid') AND
    CASE WHEN c.cart_head IS NULL THEN sum(c.price-c.promo_cents)>=NEW.cents
    ELSE count(*) BETWEEN 2 AND 10 AND sum(c.price)=NEW.cents END
 ) THEN RAISE EXCEPTION '渠道实收与成交金额不一致'; END IF;
 RETURN NEW;
END $$;
CREATE OR REPLACE FUNCTION guard_partial() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sale purchases%ROWTYPE; paid bigint; returned bigint; routed bigint; tender payment_parts%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' THEN
   IF OLD.state<>'pending' THEN RAISE EXCEPTION '退款已终结'; END IF;
   RETURN NEW;
 END IF;
 SELECT * INTO STRICT sale FROM purchases WHERE tenant=NEW.tenant AND id=NEW.order_id FOR UPDATE;
 paid:=sale.price-sale.promo_cents;
 SELECT coalesce(sum(cents),0),coalesce(sum(channel),0) INTO returned,routed
 FROM partial_refunds WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state<>'failed';
 IF TG_TABLE_NAME='order_reversals' THEN
   IF NOT NEW.via_parts AND EXISTS(SELECT FROM checkouts WHERE tenant=sale.tenant AND order_id=sale.id AND cart_head IS NOT NULL) THEN RAISE EXCEPTION '合并支付须按子单原路退款'; END IF;
   IF (NEW.via_parts AND (returned<>paid OR EXISTS(SELECT FROM partial_refunds WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state='pending')))
       OR (NOT NEW.via_parts AND returned>0) THEN RAISE EXCEPTION '请核对分次退款'; END IF;
 ELSIF TG_TABLE_NAME='support_credits' THEN
   IF returned>0 THEN RAISE EXCEPTION '已有分次退款'; END IF;
 ELSE
   SELECT * INTO tender FROM payment_parts WHERE tenant=sale.tenant AND buyer=sale.buyer
      AND checkout_id=sale.request_id AND state='applied';
   IF sale.state<>'claimed' OR sale.buyer=NEW.actor OR NEW.state<>'pending' OR NEW.cents>paid-returned
    OR NEW.payment IS DISTINCT FROM tender.request_id OR coalesce(tender.cents,0)>paid
    OR NEW.channel+routed<>div((returned+NEW.cents)::numeric*coalesce(tender.cents,0),paid)
    OR EXISTS(SELECT FROM order_reversals WHERE tenant=NEW.tenant AND order_id=NEW.order_id)
    OR EXISTS(SELECT FROM support_credits WHERE tenant=NEW.tenant AND order_id=NEW.order_id)
   THEN RAISE EXCEPTION '退款来源或金额不符'; END IF;
 END IF;
 RETURN NEW;
END $$;
