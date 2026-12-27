-- 现有密文沿用原 AES-GCM 封装和关联数据，首次升级登记为版本 1。
ALTER TABLE account_factors ADD COLUMN key_version integer NOT NULL DEFAULT 1 CHECK(key_version>0);
ALTER TABLE mail_outbox ADD COLUMN key_version integer NOT NULL DEFAULT 1 CHECK(key_version>0);
CREATE INDEX factors_by_key ON account_factors(tenant,key_version,buyer);
CREATE INDEX mail_by_key ON mail_outbox(tenant,key_version,id) WHERE sealed IS NOT NULL;

CREATE TABLE data_key_tags (
 scope text NOT NULL CHECK(scope IN ('mfa','mail')),
 version integer NOT NULL CHECK(version BETWEEN 1 AND 999999999),
 tag text NOT NULL UNIQUE,
 PRIMARY KEY(scope,version)
);
CREATE TABLE data_rotations (
 tenant uuid NOT NULL, scope text NOT NULL, version integer NOT NULL,
 actor uuid NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,scope,version),
 FOREIGN KEY(scope,version) REFERENCES data_key_tags(scope,version),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON data_key_tags,data_rotations TO accthub_runtime;
