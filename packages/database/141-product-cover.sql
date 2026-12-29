-- 只保存缩略图。封面是重要资料，沿用店铺审核，禁止远程跟踪地址。
ALTER TABLE offers ADD COLUMN cover text NOT NULL DEFAULT ''
 CHECK (cover='' OR (length(cover)<=5600 AND cover ~ '^data:image/webp;base64,UklGR[A-Za-z0-9+/]+={0,2}$')),
 DROP CONSTRAINT offers_follows_check,
 ADD CONSTRAINT offers_follows_check CHECK (follows <@ ARRAY['title','description','category','priority','cover'] AND cardinality(follows)<=5);
DROP TRIGGER review_offer ON offers;
DROP TRIGGER propagate_listing ON offers;
DROP TRIGGER detach_edited_fields ON offers;
CREATE OR REPLACE FUNCTION enforce_listing_review() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE
 parent_id uuid;
 rule text;
 changed boolean := false;
BEGIN
 SELECT b.parent INTO parent_id FROM branches b WHERE b.branch=NEW.tenant;
 IF NOT FOUND THEN
   NEW.listing_state := CASE WHEN NEW.published THEN 'approved' ELSE 'draft' END;
   RETURN NEW;
 END IF;
 PERFORM pg_advisory_xact_lock_shared(hashtextextended('listing:'||NEW.tenant::text,0));
 SELECT CASE WHEN a.suspended OR NOT coalesce(c.allow_private,true)
     OR NOT coalesce((p.rules->>'saas_allow_private_products_global')::boolean,true)
   THEN 'blocked' ELSE coalesce(r.mode,'first') END INTO rule
 FROM branches b JOIN accounts a ON (a.tenant,a.buyer)=(b.parent,b.agent)
 LEFT JOIN branch_controls c ON (c.tenant,c.buyer)=(b.parent,b.agent)
 LEFT JOIN branch_policy p ON p.tenant=b.parent
 LEFT JOIN listing_policies r ON r.branch=b.branch WHERE b.branch=NEW.tenant;
 IF TG_OP='INSERT' THEN
   NEW.listing_state := 'draft';
   NEW.listing_revision := 1;
 ELSE
   changed := ROW(NEW.cover,NEW.title,NEW.price,NEW.description,NEW.category,NEW.tags,NEW.family,NEW.variant,NEW.kind,
     NEW.warranty_days,NEW.service_days,NEW.instant,NEW.translations,NEW.member_bps,NEW.restricted)
     IS DISTINCT FROM ROW(OLD.cover,OLD.title,OLD.price,OLD.description,OLD.category,OLD.tags,OLD.family,OLD.variant,OLD.kind,
     OLD.warranty_days,OLD.service_days,OLD.instant,OLD.translations,OLD.member_bps,OLD.restricted);
   NEW.listing_revision := OLD.listing_revision+1;
   IF NEW.listing_state<>OLD.listing_state THEN
     IF changed OR OLD.listing_state<>'pending' OR NEW.listing_state NOT IN ('approved','rejected')
       OR current_setting('accthub.tenant',true) IS DISTINCT FROM 'system'
       OR NOT EXISTS(SELECT FROM listing_decisions WHERE tenant=parent_id AND branch=NEW.tenant
         AND sku=NEW.sku AND revision=OLD.listing_revision AND approved=(NEW.listing_state='approved')) THEN
       RAISE EXCEPTION 'invalid listing decision';
     END IF;
     IF NEW.listing_state='rejected' THEN NEW.published := false; RETURN NEW; END IF;
   ELSIF changed AND rule='material' AND OLD.listing_state='approved' THEN
     NEW.listing_state := 'draft';
   END IF;
 END IF;
 IF NEW.archived_at IS NOT NULL THEN
   NEW.published := false;
   NEW.listing_state := 'draft';
 ELSIF NEW.published THEN
   IF rule='blocked' THEN
     NEW.published := false;
     NEW.listing_state := 'blocked';
   ELSIF NEW.listing_state='approved' OR rule='auto' THEN
     NEW.listing_state := 'approved';
   ELSE
     NEW.published := false;
     NEW.listing_state := 'pending';
   END IF;
 ELSIF NEW.listing_state='pending' AND NOT changed THEN
   NEW.listing_state := 'draft';
 END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION enforce_listing_review() FROM PUBLIC;
CREATE TRIGGER review_offer BEFORE INSERT OR UPDATE OF published,cover,title,price,description,category,tags,
 family,variant,kind,warranty_days,service_days,instant,translations,member_bps,restricted,archived_at,
 listing_state,listing_revision ON offers FOR EACH ROW EXECUTE FUNCTION enforce_listing_review();
CREATE OR REPLACE FUNCTION propagate_listing() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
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
 cover=CASE WHEN 'cover'=ANY(d.follows) THEN NEW.cover ELSE d.cover END,
 title=CASE WHEN 'title'=ANY(d.follows) THEN NEW.title ELSE d.title END,
 description=CASE WHEN 'description'=ANY(d.follows) THEN NEW.description ELSE d.description END,
 category=CASE WHEN 'category'=ANY(d.follows) THEN NEW.category ELSE d.category END,
 version=d.version+1
 FROM supply_agreements a
 WHERE a.supplier=NEW.tenant AND a.source=NEW.sku AND a.state='active' AND a.expires>clock_timestamp()
 AND a.retailer=d.tenant AND a.sku=d.sku AND d.archived_at IS NULL
 AND (('cover'=ANY(d.follows) AND NEW.cover<>d.cover) OR ('title'=ANY(d.follows) AND NEW.title<>d.title)
 OR ('description'=ANY(d.follows) AND NEW.description<>d.description)
 OR ('category'=ANY(d.follows) AND NEW.category<>d.category));
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION propagate_listing() FROM PUBLIC;
CREATE TRIGGER propagate_listing AFTER UPDATE OF cover,title,description,category,priority,published,listing_state ON offers
 FOR EACH ROW EXECUTE FUNCTION propagate_listing();

-- 店内编辑只解除修改字段的跟随。来自上游的更新和首次开启跟随保留选择。
CREATE OR REPLACE FUNCTION detach_edited_fields() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE src offers%ROWTYPE;
BEGIN
 IF cardinality(OLD.follows)=0 THEN RETURN NEW; END IF;
 SELECT o.* INTO src FROM supply_agreements a JOIN offers o ON o.tenant=a.supplier AND o.sku=a.source
 WHERE a.retailer=NEW.tenant AND a.sku=NEW.sku AND a.state='active';
 IF OLD.cover<>NEW.cover AND NEW.cover IS DISTINCT FROM src.cover THEN NEW.follows:=array_remove(NEW.follows,'cover'); END IF;
 IF OLD.title<>NEW.title AND NEW.title IS DISTINCT FROM src.title THEN NEW.follows:=array_remove(NEW.follows,'title'); END IF;
 IF OLD.description<>NEW.description AND NEW.description IS DISTINCT FROM src.description THEN NEW.follows:=array_remove(NEW.follows,'description'); END IF;
 IF OLD.category<>NEW.category AND NEW.category IS DISTINCT FROM src.category THEN NEW.follows:=array_remove(NEW.follows,'category'); END IF;
 IF OLD.priority<>NEW.priority AND NEW.priority IS DISTINCT FROM src.priority THEN NEW.follows:=array_remove(NEW.follows,'priority'); END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION detach_edited_fields() FROM PUBLIC;
CREATE TRIGGER detach_edited_fields BEFORE UPDATE OF cover,title,description,category,priority ON offers
 FOR EACH ROW EXECUTE FUNCTION detach_edited_fields();
