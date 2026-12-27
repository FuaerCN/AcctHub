CREATE TABLE store_sessions (
  digest text PRIMARY KEY,
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  expires_at timestamptz NOT NULL
);

CREATE TABLE offers (
  tenant uuid NOT NULL,
  sku uuid NOT NULL,
  title text NOT NULL CHECK (length(title) > 0),
  price bigint NOT NULL CHECK (price > 0),
  cost bigint NOT NULL CHECK (cost >= 0),
  available integer NOT NULL CHECK (available >= 0),
  PRIMARY KEY (tenant,sku)
);

-- 本地数字授权，付款保留名额，领取确认收入。一个请求只购买一份。
CREATE TABLE purchases (
  tenant uuid NOT NULL,
  buyer uuid NOT NULL,
  request_id uuid NOT NULL,
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  sku uuid NOT NULL,
  title text NOT NULL,
  price bigint NOT NULL CHECK(price > 0),
  cost bigint NOT NULL CHECK(cost >= 0),
  state text NOT NULL DEFAULT 'reserved' CHECK(state IN ('reserved','claimed','refunded')),
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (tenant,buyer,request_id),
  FOREIGN KEY (tenant,sku) REFERENCES offers(tenant,sku),
  CHECK ((state = 'reserved') = (finished_at IS NULL))
);
CREATE INDEX buyer_history ON purchases (tenant,buyer,created_at DESC,id DESC);

CREATE FUNCTION protect_purchase() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' OR OLD.state <> 'reserved' OR NEW.state = 'reserved'
    OR (to_jsonb(NEW) - 'state' - 'finished_at') <> (to_jsonb(OLD) - 'state' - 'finished_at')
  THEN RAISE EXCEPTION '订单事实不可覆盖'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER purchase_transition BEFORE UPDATE OR DELETE ON purchases
FOR EACH ROW EXECUTE FUNCTION protect_purchase();
