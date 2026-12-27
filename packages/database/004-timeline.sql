-- 使用业务发生时间排序，不能使用异步消费顺序。
CREATE TABLE purchase_timeline (
  tenant uuid NOT NULL,
  order_id uuid NOT NULL REFERENCES purchases(id),
  state text NOT NULL CHECK (state IN ('reserved','claimed','refunded')),
  occurred_at timestamptz NOT NULL,
  PRIMARY KEY (tenant, order_id, state)
);

CREATE INDEX jobs_next_poll ON jobs (available_at, tenant)
  WHERE status IN ('ready','leased');
