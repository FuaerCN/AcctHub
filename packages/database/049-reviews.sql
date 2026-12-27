ALTER TABLE fulfillment_limits ADD COLUMN review_cents bigint NOT NULL DEFAULT 0 CHECK(review_cents>=0);
-- 仅普通零售订单留存下单时的审核依据。改阈值不改变在途订单。
CREATE TABLE fulfillment_reviews (
 tenant uuid NOT NULL, order_id uuid NOT NULL, version integer NOT NULL,
 requested_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,order_id),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
 FOREIGN KEY(tenant,version) REFERENCES fulfillment_limits(tenant,version)
);
CREATE INDEX fulfillment_wait ON fulfillment_reviews(tenant,requested_at,order_id);
CREATE TABLE fulfillment_approvals (
 tenant uuid NOT NULL, order_id uuid NOT NULL, actor uuid NOT NULL,
 approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,order_id),
 FOREIGN KEY(tenant,order_id) REFERENCES fulfillment_reviews(tenant,order_id),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT ON fulfillment_reviews,fulfillment_approvals TO accthub_runtime;
