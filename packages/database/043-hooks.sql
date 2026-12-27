-- 时间线和退款冲正写入时同步记录通知事实。部署端点与签名密钥不入库。
CREATE TABLE hook_deliveries (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant uuid NOT NULL,
 order_id uuid NOT NULL,
 state text NOT NULL CHECK(state IN ('reserved','claimed','refunded','revoked')),
 occurred_at timestamptz NOT NULL,
 status text NOT NULL DEFAULT 'ready' CHECK(status IN ('ready','leased','sent','dead')),
 generation integer NOT NULL DEFAULT 0 CHECK(generation>=0),
 attempts integer NOT NULL DEFAULT 0 CHECK(attempts BETWEEN 0 AND 6),
 due_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 http_status integer,
 UNIQUE(tenant,order_id,state),
 UNIQUE(tenant,id),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
CREATE INDEX hook_due ON hook_deliveries(tenant,due_at,id) WHERE status IN ('ready','leased');
CREATE INDEX hook_history ON hook_deliveries(tenant,occurred_at DESC,id) WHERE generation>0;
CREATE TABLE hook_retries (
 tenant uuid NOT NULL, id uuid NOT NULL, generation integer NOT NULL,
 actor uuid NOT NULL, retried_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id,generation),
 FOREIGN KEY(tenant,id) REFERENCES hook_deliveries(tenant,id),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,UPDATE(status,generation,attempts,due_at,http_status) ON hook_deliveries TO accthub_runtime;
GRANT SELECT,INSERT ON hook_retries TO accthub_runtime;

CREATE FUNCTION capture_delivery() RETURNS trigger LANGUAGE plpgsql
 SECURITY DEFINER SET search_path=pg_catalog,public,pg_temp AS $$
BEGIN
 IF TG_TABLE_NAME='purchase_timeline' THEN
   INSERT INTO hook_deliveries(tenant,order_id,state,occurred_at)
   VALUES(NEW.tenant,NEW.order_id,NEW.state,NEW.occurred_at);
 ELSE
   INSERT INTO hook_deliveries(tenant,order_id,state,occurred_at)
   VALUES(NEW.tenant,NEW.order_id,'revoked',NEW.created_at);
 END IF;
 RETURN NEW;
END $$;
REVOKE EXECUTE ON FUNCTION capture_delivery() FROM PUBLIC;
CREATE TRIGGER timeline_delivery AFTER INSERT ON purchase_timeline
 FOR EACH ROW EXECUTE FUNCTION capture_delivery();
CREATE TRIGGER reversal_delivery AFTER INSERT ON order_reversals
 FOR EACH ROW EXECUTE FUNCTION capture_delivery();
