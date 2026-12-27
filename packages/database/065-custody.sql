-- 各站共享托管发布历史，空目录启动时同样需要核对版本和来源。仅存摘要与版本。
CREATE TABLE custody_releases (
 revision bigint PRIMARY KEY CHECK (revision BETWEEN 1 AND 9007199254740991),
 source text NOT NULL CHECK (source ~ '^[a-f0-9]{64}$'),
 tags jsonb NOT NULL CHECK (jsonb_typeof(tags)='object' AND tags ?& ARRAY['card','mfa','mail']),
 card_floor integer NOT NULL CHECK (card_floor BETWEEN 1 AND 999999999),
 mfa_floor integer NOT NULL CHECK (mfa_floor BETWEEN 1 AND 999999999),
 mail_floor integer NOT NULL CHECK (mail_floor BETWEEN 1 AND 999999999),
 published_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
GRANT SELECT, INSERT(revision,source,tags,card_floor,mfa_floor,mail_floor) ON custody_releases TO accthub_runtime;
CREATE TRIGGER custody_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON custody_releases
 FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();
