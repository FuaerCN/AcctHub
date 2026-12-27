ALTER TABLE offers ADD COLUMN warranty_days integer NOT NULL DEFAULT 7 CHECK (warranty_days BETWEEN 0 AND 3650);
ALTER TABLE purchases ADD COLUMN warranty_days integer NOT NULL DEFAULT 7 CHECK (warranty_days BETWEEN 0 AND 3650);

ALTER TABLE stock_cards ADD COLUMN corrupted_at timestamptz,
  ADD COLUMN original_order_id uuid,
  ADD FOREIGN KEY (tenant,original_order_id) REFERENCES purchases(tenant,id),
  ADD CHECK ((corrupted_at IS NULL) = (original_order_id IS NULL)),
  ADD CHECK (corrupted_at IS NULL OR order_id IS NULL);
DROP INDEX available_cards;
CREATE INDEX available_cards ON stock_cards (tenant,sku,id) WHERE order_id IS NULL AND corrupted_at IS NULL;
CREATE FUNCTION freeze_corrupted_card() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.corrupted_at IS NOT NULL THEN RAISE EXCEPTION '隔离卡密不可修改或重新销售'; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER quarantine BEFORE UPDATE OR DELETE ON stock_cards
FOR EACH ROW EXECUTE FUNCTION freeze_corrupted_card();

-- 一笔订单一条连续会话。版本是订单内顺序，消息同时构成状态审计日志。
CREATE TABLE support_events (
  tenant uuid NOT NULL,
  order_id uuid NOT NULL,
  revision integer NOT NULL CHECK (revision > 0),
  actor uuid NOT NULL,
  staff boolean NOT NULL,
  action text NOT NULL CHECK (action IN ('message','close','replace')),
  body text NOT NULL CHECK (length(body) <= 1500 AND (action <> 'message' OR length(btrim(body)) > 0)),
  opened_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  old_card bigint REFERENCES stock_cards(id),
  new_card bigint REFERENCES stock_cards(id),
  replacement_cost bigint CHECK (replacement_cost >= 0),
  CHECK ((action = 'replace') = (replacement_cost IS NOT NULL)),
  PRIMARY KEY(tenant,order_id,revision),
  FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
  FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
  CHECK ((action = 'replace') = (old_card IS NOT NULL)),
  CHECK ((action = 'replace') = (new_card IS NOT NULL)),
  CHECK (action <> 'replace' OR (staff AND old_card <> new_card))
);
CREATE FUNCTION freeze_support_events() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '售后记录仅可追加';
END $$;
CREATE TRIGGER support_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON support_events
FOR EACH STATEMENT EXECUTE FUNCTION freeze_support_events();
