-- 只有零售方显式选中的资料随有效协议更新，价格与可售权益由交易规则决定。
ALTER TABLE offers ADD COLUMN follows text[] NOT NULL DEFAULT '{}'
 CHECK (follows <@ ARRAY['title','description','category','priority'] AND cardinality(follows)<=4);

CREATE FUNCTION propagate_listing() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF NOT NEW.published OR NEW.restricted OR NEW.archived_at IS NOT NULL OR
    EXISTS(SELECT FROM tenants WHERE tenant=NEW.tenant AND paused) THEN RETURN NEW; END IF;
 UPDATE offers d SET priority=NEW.priority,version=d.version+1
 FROM supply_agreements a
 WHERE a.supplier=NEW.tenant AND a.source=NEW.sku AND a.state='active' AND a.expires>clock_timestamp()
 AND a.retailer=d.tenant AND a.sku=d.sku AND d.archived_at IS NULL
 AND 'priority'=ANY(d.follows) AND NEW.priority<>d.priority;
 UPDATE offers d SET
 title=CASE WHEN 'title'=ANY(d.follows) THEN NEW.title ELSE d.title END,
 description=CASE WHEN 'description'=ANY(d.follows) THEN NEW.description ELSE d.description END,
 category=CASE WHEN 'category'=ANY(d.follows) THEN NEW.category ELSE d.category END,
 version=d.version+1
 FROM supply_agreements a
 WHERE a.supplier=NEW.tenant AND a.source=NEW.sku AND a.state='active' AND a.expires>clock_timestamp()
 AND a.retailer=d.tenant AND a.sku=d.sku AND d.archived_at IS NULL
 AND (('title'=ANY(d.follows) AND NEW.title<>d.title)
 OR ('description'=ANY(d.follows) AND NEW.description<>d.description)
 OR ('category'=ANY(d.follows) AND NEW.category<>d.category));
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION propagate_listing() FROM PUBLIC;
CREATE TRIGGER propagate_listing AFTER UPDATE OF title,description,category,priority,published,listing_state ON offers
 FOR EACH ROW EXECUTE FUNCTION propagate_listing();

-- 店内编辑只解除修改字段的跟随。来自上游的更新和首次开启跟随保留选择。
CREATE FUNCTION detach_edited_fields() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE src offers%ROWTYPE;
BEGIN
 IF cardinality(OLD.follows)=0 THEN RETURN NEW; END IF;
 SELECT o.* INTO src FROM supply_agreements a JOIN offers o ON o.tenant=a.supplier AND o.sku=a.source
 WHERE a.retailer=NEW.tenant AND a.sku=NEW.sku AND a.state='active';
 IF OLD.title<>NEW.title AND NEW.title IS DISTINCT FROM src.title THEN NEW.follows:=array_remove(NEW.follows,'title'); END IF;
 IF OLD.description<>NEW.description AND NEW.description IS DISTINCT FROM src.description THEN NEW.follows:=array_remove(NEW.follows,'description'); END IF;
 IF OLD.category<>NEW.category AND NEW.category IS DISTINCT FROM src.category THEN NEW.follows:=array_remove(NEW.follows,'category'); END IF;
 IF OLD.priority<>NEW.priority AND NEW.priority IS DISTINCT FROM src.priority THEN NEW.follows:=array_remove(NEW.follows,'priority'); END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION detach_edited_fields() FROM PUBLIC;
CREATE TRIGGER detach_edited_fields BEFORE UPDATE OF title,description,category,priority ON offers
 FOR EACH ROW EXECUTE FUNCTION detach_edited_fields();
