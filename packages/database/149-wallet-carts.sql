-- 同一钱包一次确认，逐行独立履约与售后。购物车请求记录与所有订单一起提交。
CREATE TABLE wallet_carts(
 tenant uuid NOT NULL,buyer uuid NOT NULL,id uuid NOT NULL,
 items jsonb NOT NULL CHECK(jsonb_array_length(items) BETWEEN 2 AND 10),
 total bigint NOT NULL CHECK(total>0),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,id),FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer)
);
ALTER TABLE wallet_carts ENABLE ROW LEVEL SECURITY;
CREATE POLICY wallet_cart_scope ON wallet_carts TO accthub_runtime USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT ON wallet_carts TO accthub_runtime;
