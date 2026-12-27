-- 邮件只在当前服务期内有效。历史待发提醒没有可验证的关联，投递时按取消处理。
ALTER TABLE mail_outbox DROP CONSTRAINT mail_outbox_status_check,
 ADD CHECK(status IN ('ready','leased','sent','dead','cancelled'));
ALTER TABLE seat_terms ADD COLUMN notice_id uuid REFERENCES mail_outbox(id);
GRANT UPDATE(notice_id) ON seat_terms TO accthub_runtime;
CREATE UNIQUE INDEX current_expiry_notice ON seat_terms(notice_id) WHERE notice_id IS NOT NULL;
