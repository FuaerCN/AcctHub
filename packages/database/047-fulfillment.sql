-- 所有渠道共用首次领取记录。冲正不会抹去已经交付过的事实。
CREATE INDEX fulfillment_window ON purchases(tenant,finished_at DESC) WHERE state='claimed';
CREATE TABLE fulfillment_limits (
 tenant uuid NOT NULL,
 version integer NOT NULL CHECK(version>0),
 actor uuid NOT NULL,
 minutes integer NOT NULL CHECK(minutes BETWEEN 1 AND 1440),
 capacity integer NOT NULL CHECK(capacity BETWEEN 0 AND 1000000),
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,version),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON fulfillment_limits TO accthub_runtime;
