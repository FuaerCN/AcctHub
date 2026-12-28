-- 审核事件和邮件任务同事务落库，发送失败由通用投递队列重试。
CREATE FUNCTION notify_fulfillment_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 INSERT INTO integration_deliveries(tenant,seq,revision,scene,reference,recipient)
 SELECT DISTINCT s.tenant,s.seq,s.revision,'risk.review',NEW.order_id::text,btrim(recipient)
 FROM integration_settings s JOIN fulfillment_limits l ON l.tenant=s.tenant AND l.version=NEW.version
 CROSS JOIN LATERAL unnest(string_to_array(l.alerts,',')) AS r(recipient)
 WHERE s.tenant=NEW.tenant AND s.kind='mail' AND s.settings->>'enabled'='true' AND btrim(recipient)<>'';
 RETURN NEW;
END $$;
CREATE TRIGGER review_alert AFTER INSERT ON fulfillment_reviews FOR EACH ROW EXECUTE FUNCTION notify_fulfillment_review();
CREATE INDEX sent_review_mail ON integration_deliveries(tenant,reference) WHERE scene='risk.review' AND status='sent';
