-- 套餐只限制新增业务。停用收费不解除额度，平台单独授权仍然有效。
ALTER TABLE shop_fee_rules ADD COLUMN product_limit integer CHECK(product_limit>=0),
 ADD COLUMN staff_limit integer CHECK(staff_limit>=0),
 ADD COLUMN allow_upstream boolean NOT NULL DEFAULT true,
 ADD CHECK(plan IS NOT NULL OR (product_limit IS NULL AND staff_limit IS NULL AND allow_upstream));

CREATE FUNCTION enforce_plan_limit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE quota integer; occupied integer;
BEGIN
 IF TG_TABLE_NAME='offers' THEN
   IF NOT NEW.published OR NEW.archived_at IS NOT NULL THEN RETURN NEW; END IF;
   IF TG_OP='UPDATE' THEN IF OLD.published THEN RETURN NEW; END IF; END IF;
 END IF;
 SELECT CASE WHEN TG_TABLE_NAME='offers' THEN r.product_limit ELSE r.staff_limit END INTO quota
 FROM shop_plans p JOIN shop_fee_rules r ON r.tenant=p.tenant AND r.plan=p.plan
 WHERE p.branch=NEW.tenant FOR SHARE OF p,r;
 IF quota IS NULL THEN RETURN NEW; END IF;
 PERFORM pg_advisory_xact_lock(hashtextextended('plan:'||TG_TABLE_NAME||':'||NEW.tenant,0));
 IF TG_TABLE_NAME='offers' THEN
   SELECT count(*) INTO occupied FROM offers WHERE tenant=NEW.tenant AND published AND archived_at IS NULL;
 ELSE
   SELECT count(*) INTO occupied FROM staff_assignments WHERE tenant=NEW.tenant AND revoked_at IS NULL
   AND (accepted_at IS NOT NULL OR expires_at>clock_timestamp());
 END IF;
 IF occupied>=quota THEN RAISE EXCEPTION '已达到套餐额度' USING ERRCODE='23514',CONSTRAINT='plan_limit'; END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION enforce_plan_limit() FROM PUBLIC;
CREATE TRIGGER zz_plan_limit BEFORE INSERT OR UPDATE OF published,listing_state ON offers FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit();
CREATE TRIGGER zz_plan_limit BEFORE INSERT ON staff_assignments FOR EACH ROW EXECUTE FUNCTION enforce_plan_limit();

CREATE OR REPLACE VIEW upstream_blocked WITH (security_barrier=true) AS
 WITH RECURSIVE blocked(tenant) AS (
  SELECT b.branch FROM branches b LEFT JOIN upstream_permissions u ON u.tenant=b.parent AND u.branch=b.branch
   LEFT JOIN shop_plans p ON p.tenant=b.parent AND p.branch=b.branch LEFT JOIN shop_fee_rules r ON r.tenant=p.tenant AND r.plan=p.plan WHERE u.enabled IS NOT TRUE OR r.allow_upstream IS FALSE
  UNION
  SELECT b.branch FROM branches b JOIN blocked p ON p.tenant=b.parent
 )
 SELECT tenant FROM blocked WHERE current_setting('accthub.tenant',true) IN ('system',tenant::text)
 OR pg_has_role(current_user,(SELECT relowner FROM pg_class WHERE oid='upstream_permissions'::regclass),'USAGE');
