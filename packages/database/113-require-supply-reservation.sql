-- 只接受已建立供货预留的未结交易，不推断采购关系或修改历史账本。
LOCK TABLE consignment_offers, checkouts, consignment_orders IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
 IF EXISTS (
   SELECT FROM checkouts h JOIN consignment_offers s USING(tenant,sku)
   WHERE h.state='pending' AND h.supply_order IS NULL
 ) OR EXISTS (
   SELECT FROM consignment_orders c JOIN purchases p ON p.tenant=c.tenant AND p.id=c.order_id
   LEFT JOIN checkouts h ON h.tenant=p.tenant AND h.buyer=p.buyer AND h.request_id=p.request_id
   WHERE p.state='reserved' AND h.supply_order IS NULL
 ) THEN
   RAISE EXCEPTION '存在无采购预留的未结代销单，请先核清再切换';
 END IF;
END $$;

CREATE FUNCTION require_supply_reservation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF (NEW.supply_order IS NOT NULL) <> EXISTS (
   SELECT FROM consignment_offers WHERE tenant=NEW.tenant AND sku=NEW.sku
 ) THEN
   RAISE EXCEPTION '代销结算与供货预留不一致';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER checkout_supply_guard BEFORE INSERT ON checkouts
 FOR EACH ROW EXECUTE FUNCTION require_supply_reservation();
