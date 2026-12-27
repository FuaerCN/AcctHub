-- 先验证游客邮箱再创建交易主体，验证码只存摘要。已有密码账号仍走原登录流程。
CREATE TABLE guest_codes (
 tenant uuid NOT NULL REFERENCES tenants(tenant), email text NOT NULL,
 digest text NOT NULL, expires_at timestamptz NOT NULL,
 PRIMARY KEY(tenant,email)
);
CREATE INDEX guest_expiry ON guest_codes(expires_at);
GRANT SELECT,INSERT,UPDATE,DELETE ON guest_codes TO accthub_runtime;
ALTER TABLE mail_outbox ALTER COLUMN buyer DROP NOT NULL,
 DROP CONSTRAINT mail_outbox_kind_check,
 ADD CHECK(kind IN ('registered','reset','changed','guest')),
 ADD CHECK((buyer IS NULL)=(kind='guest'));
