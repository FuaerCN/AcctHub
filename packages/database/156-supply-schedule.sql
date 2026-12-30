-- 保留原始签约价。新供货价必须双方确认，既有预留以 supply_steps 的成交快照为准。
DO $$
DECLARE original text;
BEGIN
 SELECT conname INTO STRICT original FROM pg_constraint
 WHERE conrelid='supply_agreements'::regclass AND contype='c'
 AND pg_get_constraintdef(oid) LIKE '%accepted_price >= cents%';
 EXECUTE format('ALTER TABLE supply_agreements DROP CONSTRAINT %I',original);
END $$;
ALTER TABLE supply_agreements ADD COLUMN first_cents bigint CHECK(first_cents>0),
 ADD CHECK(accepted_price>=coalesce(first_cents,cents));
GRANT UPDATE(cents,first_cents,expires) ON supply_agreements TO accthub_runtime;

CREATE TABLE supply_price_changes (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 agreement uuid NOT NULL REFERENCES supply_agreements(id),
 proposed_by uuid NOT NULL, decided_by uuid,
 proposed_at timestamptz NOT NULL DEFAULT clock_timestamp(), decided_at timestamptz, applied_at timestamptz,
 prior bigint NOT NULL CHECK(prior>0), cents bigint NOT NULL CHECK(cents BETWEEN 1 AND 999999999999 AND cents<>prior),
 starts timestamptz, valid_until timestamptz NOT NULL,
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','scheduled','applied','cancelled','paused')),
 CHECK(starts IS NULL OR starts<valid_until),
 CHECK((state='pending')=(decided_at IS NULL)),
 CHECK((state='pending')=(decided_by IS NULL)),
 CHECK((state IN ('paused','applied'))=(applied_at IS NOT NULL))
);
CREATE UNIQUE INDEX supply_price_pending ON supply_price_changes(agreement) WHERE state IN ('pending','scheduled');
CREATE INDEX supply_price_due ON supply_price_changes(starts,id) WHERE state='scheduled';
ALTER TABLE supply_price_changes ENABLE ROW LEVEL SECURITY;
CREATE POLICY price_change_system ON supply_price_changes FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true)='system') WITH CHECK(current_setting('accthub.tenant',true)='system');
GRANT SELECT,INSERT,UPDATE(state,decided_by,decided_at,applied_at) ON supply_price_changes TO accthub_runtime;

-- 经营预检和调价共用店铺实际规则，结算时仍按实付金额复核。
CREATE FUNCTION listing_fee(shop uuid,product uuid,amount bigint) RETURNS bigint LANGUAGE sql STABLE AS $$
 SELECT coalesce((SELECT least(amount,r.cap,r.fixed+round(amount::numeric*r.bps/10000)::bigint)
 FROM branches b JOIN shop_fee_rules r ON r.tenant=b.parent AND r.enabled
 LEFT JOIN shop_plans p ON p.tenant=b.parent AND p.branch=b.branch
 WHERE b.branch=shop AND (r.branch IS NULL OR r.branch=shop) AND (r.sku IS NULL OR r.sku=product)
 AND (r.plan IS NULL OR r.plan=p.plan)
 ORDER BY (r.sku IS NOT NULL) DESC,(r.branch IS NOT NULL) DESC,(r.plan IS NOT NULL) DESC LIMIT 1),0)
$$;
REVOKE ALL ON FUNCTION listing_fee(uuid,uuid,bigint) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION listing_fee(uuid,uuid,bigint) TO accthub_runtime;
