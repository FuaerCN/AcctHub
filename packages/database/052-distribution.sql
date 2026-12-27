-- 批量分销回执仅保存请求摘要和子请求号，交付内容按原订单权限重新核对。
CREATE TABLE reseller_batches(
 tenant uuid NOT NULL,buyer uuid NOT NULL,request_id uuid NOT NULL,
 signature text NOT NULL,children uuid[] NOT NULL CHECK(cardinality(children) BETWEEN 1 AND 20),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,request_id),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON reseller_batches TO accthub_runtime;

ALTER TABLE upstream_orders ALTER COLUMN remote_sku TYPE text USING remote_sku::text,
 ALTER COLUMN remote_id TYPE text USING remote_id::text,
 ADD COLUMN protocol text NOT NULL DEFAULT 'accthub' CHECK(protocol IN ('accthub','json','yunshu')),
 ADD COLUMN mapping text;
GRANT UPDATE(remote_id) ON upstream_orders TO accthub_runtime;
