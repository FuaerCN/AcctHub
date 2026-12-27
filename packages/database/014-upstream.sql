-- 在发起外部请求前写入采购意图。中断后只能按原始上游请求号核对。
CREATE TABLE upstream_orders (
 tenant uuid NOT NULL,
 request_id uuid NOT NULL,
 actor uuid NOT NULL,
 source text NOT NULL,
 origin text NOT NULL,
 remote_sku uuid NOT NULL,
 remote_request uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
 remote_id uuid,
 sku uuid NOT NULL,
 cents bigint NOT NULL CHECK(cents>0),
 state text NOT NULL DEFAULT 'unknown' CHECK (state IN ('unknown','imported','rejected','review')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 imported_at timestamptz,
 PRIMARY KEY(tenant,request_id),
 UNIQUE(tenant,source,remote_id),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku),
 CHECK ((state='imported') = (imported_at IS NOT NULL)),
 CHECK (state<>'imported' OR remote_id IS NOT NULL)
);
CREATE INDEX upstream_recent ON upstream_orders (tenant,created_at DESC);
