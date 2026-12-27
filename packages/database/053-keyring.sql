ALTER TABLE stock_cards ADD COLUMN key_version integer NOT NULL DEFAULT 1 CHECK(key_version>0);
CREATE INDEX cards_by_key ON stock_cards(tenant,key_version,id);
CREATE TABLE card_rotations (
 tenant uuid NOT NULL REFERENCES tenants(tenant), version integer NOT NULL CHECK(version>1),
 actor uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version), FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
CREATE TABLE card_key_tags (
 version integer PRIMARY KEY CHECK(version>0), tag text NOT NULL UNIQUE
);
GRANT SELECT,INSERT ON card_key_tags,card_rotations TO accthub_runtime;
-- 隔离行只允许用更高版本重新密封，不改变任何业务字段。
CREATE OR REPLACE FUNCTION freeze_corrupted_card() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF OLD.corrupted_at IS NOT NULL THEN
   IF TG_OP='DELETE' OR NEW.key_version<=OLD.key_version OR
     (to_jsonb(NEW)-ARRAY['key_version','sealed','fingerprint']) IS DISTINCT FROM
     (to_jsonb(OLD)-ARRAY['key_version','sealed','fingerprint'])
   THEN RAISE EXCEPTION '隔离卡密不可修改或重新销售'; END IF;
 END IF;
 IF TG_OP='DELETE' THEN RETURN OLD; END IF;
 RETURN NEW;
END $$;
