-- 经营岗位与购买、代理身份分开。接受邀请后生效，撤销保留原记录。
CREATE TABLE staff_assignments(
 tenant uuid NOT NULL, buyer uuid NOT NULL, id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 issuer uuid NOT NULL, duty text NOT NULL CHECK(duty IN ('operations','warehouse','support','procurement','finance','audit')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT clock_timestamp()+interval '7 days',
 accepted_at timestamptz, revoked_at timestamptz, revoked_by uuid,
 CHECK(buyer<>issuer), CHECK((revoked_at IS NULL)=(revoked_by IS NULL)),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,issuer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,revoked_by) REFERENCES accounts(tenant,buyer)
);
CREATE UNIQUE INDEX one_staff_assignment ON staff_assignments(tenant,buyer) WHERE revoked_at IS NULL;
ALTER TABLE staff_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_scope ON staff_assignments FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(accepted_at,revoked_at,revoked_by) ON staff_assignments TO accthub_runtime;
