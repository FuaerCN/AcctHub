-- 上架门禁覆盖编辑器、批量发布和分店定价。库存变更不触发复审。
ALTER TABLE offers ADD COLUMN listing_state text NOT NULL DEFAULT 'draft'
 CHECK(listing_state IN ('draft','pending','approved','rejected','blocked')),
 ADD COLUMN listing_revision integer NOT NULL DEFAULT 1;
UPDATE offers SET listing_state='approved' WHERE published;
ALTER TABLE offers ADD CHECK(NOT published OR listing_state='approved');
CREATE INDEX pending_listings ON offers(tenant,sku) WHERE listing_state='pending';
CREATE TABLE listing_policies (
 tenant uuid NOT NULL, branch uuid PRIMARY KEY REFERENCES branches(branch),
 mode text NOT NULL CHECK(mode IN ('first','material','auto','blocked')),
 actor uuid NOT NULL, version integer NOT NULL CHECK(version>0),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE listing_decisions (
 tenant uuid NOT NULL, branch uuid NOT NULL, sku uuid NOT NULL,
 revision integer NOT NULL, actor uuid NOT NULL, approved boolean NOT NULL,
 note text NOT NULL CHECK(length(note)<=300 AND (approved OR length(btrim(note))>0)),
 snapshot jsonb NOT NULL, decided_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(branch,sku,revision),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(branch,sku) REFERENCES offers(tenant,sku)
);
ALTER TABLE listing_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE listing_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY listing_rules ON listing_policies FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)='system')
 WITH CHECK(current_setting('accthub.tenant',true)='system' AND EXISTS(
 SELECT FROM branches b WHERE b.parent=listing_policies.tenant AND b.branch=listing_policies.branch));
CREATE POLICY listing_history ON listing_decisions FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)='system')
 WITH CHECK(current_setting('accthub.tenant',true)='system' AND EXISTS(
 SELECT FROM branches b WHERE b.parent=listing_decisions.tenant AND b.branch=listing_decisions.branch));
GRANT SELECT,INSERT,UPDATE ON listing_policies TO accthub_runtime;
GRANT SELECT,INSERT ON listing_decisions TO accthub_runtime;

CREATE FUNCTION enforce_listing_review() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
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
   changed := ROW(NEW.title,NEW.price,NEW.description,NEW.category,NEW.tags,NEW.family,NEW.variant,NEW.kind,
     NEW.warranty_days,NEW.service_days,NEW.instant,NEW.translations,NEW.member_bps,NEW.restricted)
     IS DISTINCT FROM ROW(OLD.title,OLD.price,OLD.description,OLD.category,OLD.tags,OLD.family,OLD.variant,OLD.kind,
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
CREATE TRIGGER review_offer BEFORE INSERT OR UPDATE OF published,title,price,description,category,tags,
 family,variant,kind,warranty_days,service_days,instant,translations,member_bps,restricted,archived_at,
 listing_state,listing_revision ON offers FOR EACH ROW EXECUTE FUNCTION enforce_listing_review();
