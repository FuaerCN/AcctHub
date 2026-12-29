-- 同一会员可接受多个岗位，每个会话仅启用一岗。
DROP INDEX one_staff_assignment;
CREATE UNIQUE INDEX staff_live_duty ON staff_assignments(tenant,buyer,duty) WHERE revoked_at IS NULL;
ALTER TABLE sessions ADD COLUMN assignment uuid REFERENCES staff_assignments(id);
