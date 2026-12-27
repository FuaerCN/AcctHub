-- 旧订单和已预留订单缺少当时的挂牌价，不用现价回填。
ALTER TABLE checkouts ADD COLUMN list_price bigint,
 ADD CONSTRAINT checkout_price_snapshot CHECK (list_price IS NULL OR
  (list_price>=price::numeric+discount AND price-promo_cents>=greatest(cost,1)
   AND (coupon IS NULL)=(discount=0)));

ALTER TABLE purchases ADD COLUMN list_price bigint, ADD COLUMN price_kind text,
 ADD COLUMN premium bigint NOT NULL DEFAULT 0,
 ADD CONSTRAINT purchase_price_snapshot CHECK (
  (list_price IS NULL AND price_kind IS NULL AND premium=0) OR
  (list_price IS NOT NULL AND price_kind IS NOT NULL
   AND price_kind IN ('retail','member','reseller','group','bundle','flash','bulk','pick','secret')
   AND premium>=0 AND (premium=0 OR price_kind='pick')
   AND price::numeric+discount<=list_price::numeric+premium
   AND (price_kind NOT IN ('retail','pick','secret') OR price::numeric+discount=list_price::numeric+premium)
   AND (price_kind NOT IN ('group','member') OR price::numeric+discount<list_price)
   AND (price_kind IN ('member','retail') OR (discount=0 AND promo_cents=0))
   AND (price_kind='reseller')=(channel='reseller')
   AND (price_kind='group')=(group_id IS NOT NULL)
   AND (price_kind='bundle')=(bundle_id IS NOT NULL)
   AND price-promo_cents>=greatest(cost,1)));

CREATE FUNCTION verify_checkout_price() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF NEW.state='paid' AND NOT EXISTS(
  SELECT 1 FROM purchases p WHERE p.tenant=NEW.tenant AND p.id=NEW.order_id
  AND p.list_price IS NOT DISTINCT FROM NEW.list_price
  AND (p.list_price IS NULL OR p.price_kind IN ('retail','member'))
 ) THEN RAISE EXCEPTION '预留挂牌价与成交快照不一致'; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_price_guard BEFORE UPDATE OF state ON checkouts
 FOR EACH ROW EXECUTE FUNCTION verify_checkout_price();
