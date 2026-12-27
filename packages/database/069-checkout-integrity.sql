-- 成交预留必须与原购买请求、金额和质保快照逐项对应。
CREATE FUNCTION close_checkout() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state <> 'pending' OR NEW.state='pending' THEN
   RAISE EXCEPTION '预留已经结束';
 END IF;
 IF NEW.state='paid' AND NOT EXISTS(
   SELECT FROM purchases p WHERE p.tenant=NEW.tenant AND p.buyer=NEW.buyer
   AND p.request_id=NEW.request_id AND p.id=NEW.order_id AND p.sku=NEW.sku
   AND p.price=NEW.price AND p.cost=NEW.cost AND p.discount=NEW.discount
   AND p.promo_cents=NEW.promo_cents AND p.coupon IS NOT DISTINCT FROM NEW.coupon
   AND p.warranty_days=NEW.warranty_days AND p.channel='store'
 ) THEN RAISE EXCEPTION '预留与购买不一致'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER close_checkout_once BEFORE UPDATE OF state,closed_at,order_id ON checkouts
 FOR EACH ROW EXECUTE FUNCTION close_checkout();

CREATE FUNCTION receive_checkout_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.state <> 'pending' OR NEW.state='pending' THEN RAISE EXCEPTION '来款已经分配'; END IF;
 IF NEW.state='applied' AND NOT EXISTS(
   SELECT FROM checkouts c WHERE c.tenant=NEW.tenant AND c.buyer=NEW.buyer
    AND c.request_id=NEW.checkout_id AND c.state='paid' AND c.price-c.promo_cents>=NEW.cents
 ) THEN RAISE EXCEPTION '渠道实收与成交金额不一致'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER receive_checkout_once BEFORE UPDATE ON checkout_payments
 FOR EACH ROW EXECUTE FUNCTION receive_checkout_payment();
