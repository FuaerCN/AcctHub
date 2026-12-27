ALTER TABLE offers ADD COLUMN translations jsonb NOT NULL DEFAULT '{}' CHECK(jsonb_typeof(translations)='object'),
 ADD COLUMN locale_revision uuid NOT NULL DEFAULT gen_random_uuid();

-- 库存变化不会影响文案；即使原文改回旧值，也需重新审核。
CREATE FUNCTION refresh_offer_copy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF ROW(OLD.title,OLD.category,OLD.description) IS DISTINCT FROM ROW(NEW.title,NEW.category,NEW.description) THEN
   NEW.translations := '{}'::jsonb;
   NEW.locale_revision := gen_random_uuid();
 ELSIF OLD.translations IS DISTINCT FROM NEW.translations THEN
   NEW.locale_revision := gen_random_uuid();
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER offer_copy_changed BEFORE UPDATE OF title,category,description,translations ON offers
 FOR EACH ROW EXECUTE FUNCTION refresh_offer_copy();

CREATE TABLE locale_reviews (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant uuid NOT NULL,
 sku uuid NOT NULL,
 actor uuid NOT NULL,
 locale text NOT NULL CHECK(locale IN ('zh-CN','zh-TW','en','ja','ko')),
 source jsonb NOT NULL,
 previous jsonb,
 approved jsonb,
 reviewed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 FOREIGN KEY (tenant,sku) REFERENCES offers(tenant,sku),
 FOREIGN KEY (tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON locale_reviews TO accthub_runtime;
