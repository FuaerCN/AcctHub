CREATE TABLE stock_returns (
 tenant uuid NOT NULL, order_id uuid NOT NULL, current_cost bigint NOT NULL CHECK(current_cost>=0),
 PRIMARY KEY(tenant,order_id),FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id)
);
GRANT INSERT,SELECT ON stock_returns TO accthub_runtime;
