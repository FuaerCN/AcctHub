-- 同一支付方式允许在钱包补差与全额支付之间切换，金额相同则复用原请求。
ALTER TABLE checkout_payments
 DROP CONSTRAINT checkout_payments_tenant_buyer_checkout_id_provider_method_key,
 ADD CONSTRAINT payment_attempt UNIQUE(tenant,buyer,checkout_id,provider,method,cents);

-- 退款只能引用同租户、同买家的真实分配结果，去向只能确认一次。
CREATE FUNCTION enforce_checkout_refund() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='INSERT' THEN
   IF NEW.destination IS NOT NULL OR NOT EXISTS (
     SELECT FROM checkout_payments x JOIN checkouts h
       ON (h.tenant,h.buyer,h.request_id)=(x.tenant,x.buyer,x.checkout_id)
     WHERE (x.tenant,x.buyer,x.request_id,x.provider,x.receipt_id,x.cents)=
       (NEW.tenant,NEW.buyer,NEW.payment,NEW.provider,NEW.receipt_id,NEW.cents)
     AND (x.state='unallocated' OR (x.state='applied' AND EXISTS (
       SELECT FROM ledger_entries e WHERE e.tenant=x.tenant::text AND e.event IN ('refund:'||h.order_id,'reversal:'||h.order_id)
       AND e.credit='wallet:'||x.buyer AND e.cents=h.price-h.promo_cents))))
   THEN RAISE EXCEPTION '退款来源不一致'; END IF;
 ELSIF OLD.destination IS NOT NULL OR NEW.destination IS NULL THEN
   RAISE EXCEPTION '退款去向已经确认';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_refund_transition BEFORE INSERT OR UPDATE ON checkout_refunds
 FOR EACH ROW EXECUTE FUNCTION enforce_checkout_refund();
