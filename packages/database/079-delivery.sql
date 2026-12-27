-- 仅普通零售可配置自动交付。付款前展示并确认策略，审核优先。
ALTER TABLE offers ADD COLUMN instant boolean NOT NULL DEFAULT false;
ALTER TABLE checkouts ADD COLUMN instant boolean NOT NULL DEFAULT false;
ALTER TABLE purchases ADD COLUMN instant boolean NOT NULL DEFAULT false;

CREATE FUNCTION enforce_delivery_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='UPDATE' THEN
   IF OLD.instant IS DISTINCT FROM NEW.instant THEN RAISE EXCEPTION '不能更改交付快照'; END IF;
 ELSIF EXISTS (SELECT FROM checkouts c WHERE c.tenant=NEW.tenant AND c.buyer=NEW.buyer
   AND c.request_id=NEW.request_id AND c.instant<>NEW.instant) THEN
   RAISE EXCEPTION '预留交付方式不一致';
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER immutable_delivery BEFORE INSERT OR UPDATE OF instant ON purchases
 FOR EACH ROW EXECUTE FUNCTION enforce_delivery_policy();
