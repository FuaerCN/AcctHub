-- 每次申请独立编号。对外只使用服务端生成的编号，客户端重放键不参与渠道路由。
CREATE TABLE partial_refunds (
 tenant uuid NOT NULL, order_id uuid NOT NULL, actor uuid NOT NULL,
 request_id uuid NOT NULL, id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 cents bigint NOT NULL CHECK(cents>0), channel bigint NOT NULL CHECK(channel BETWEEN 0 AND cents),
 payment uuid REFERENCES checkout_payments(request_id),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 3 AND 200),
 state text NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','succeeded','failed')),
 receipt text,created_at timestamptz NOT NULL DEFAULT clock_timestamp(),resolved_at timestamptz,
 next_check timestamptz NOT NULL DEFAULT clock_timestamp()+interval '2 minutes',
 attempts integer NOT NULL DEFAULT 0,
 UNIQUE(tenant,request_id), UNIQUE(payment,receipt),
 FOREIGN KEY(tenant,order_id) REFERENCES purchases(tenant,id),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 CHECK(channel=0 OR payment IS NOT NULL),
 CHECK((state='pending')=(resolved_at IS NULL)),
 CHECK((state='pending' OR channel=0)=(receipt IS NULL))
);
CREATE UNIQUE INDEX partial_one_pending ON partial_refunds(tenant,order_id) WHERE state='pending';
CREATE INDEX partial_history ON partial_refunds(tenant,order_id,created_at,id);
CREATE INDEX partial_retry ON partial_refunds(next_check,id) WHERE state='pending';
ALTER TABLE partial_refunds ENABLE ROW LEVEL SECURITY;
CREATE POLICY partial_scope ON partial_refunds FOR ALL TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text))
 WITH CHECK(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT,INSERT,UPDATE(state,receipt,resolved_at,attempts,next_check) ON partial_refunds TO accthub_runtime;
ALTER TABLE order_reversals ADD COLUMN via_parts boolean NOT NULL DEFAULT false;

-- 以销售单为互斥点，退款中的款项也占用可退额度。累计整退只触发一次权益和佣金冲正。
CREATE FUNCTION guard_partial() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE sale purchases%ROWTYPE; paid bigint; returned bigint; routed bigint; tender checkout_payments%ROWTYPE;
BEGIN
 IF TG_OP='UPDATE' THEN
   IF OLD.state<>'pending' THEN RAISE EXCEPTION '退款已终结'; END IF;
   RETURN NEW;
 END IF;
 SELECT * INTO STRICT sale FROM purchases WHERE tenant=NEW.tenant AND id=NEW.order_id FOR UPDATE;
 paid:=sale.price-sale.promo_cents;
 SELECT coalesce(sum(cents),0),coalesce(sum(channel),0) INTO returned,routed
 FROM partial_refunds WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state<>'failed';
 IF TG_TABLE_NAME='order_reversals' THEN
   IF (NEW.via_parts AND (returned<>paid OR EXISTS(SELECT FROM partial_refunds WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state='pending')))
       OR (NOT NEW.via_parts AND returned>0) THEN RAISE EXCEPTION '请核对分次退款'; END IF;
 ELSIF TG_TABLE_NAME='support_credits' THEN
   IF returned>0 THEN RAISE EXCEPTION '已有分次退款'; END IF;
 ELSE
   SELECT * INTO tender FROM checkout_payments WHERE tenant=sale.tenant AND buyer=sale.buyer
      AND checkout_id=sale.request_id AND state='applied';
   IF sale.state<>'claimed' OR sale.buyer=NEW.actor OR NEW.state<>'pending' OR NEW.cents>paid-returned
    OR NEW.payment IS DISTINCT FROM tender.request_id OR coalesce(tender.cents,0)>paid
    OR NEW.channel+routed<>div((returned+NEW.cents)::numeric*coalesce(tender.cents,0),paid)
    OR EXISTS(SELECT FROM order_reversals WHERE tenant=NEW.tenant AND order_id=NEW.order_id)
    OR EXISTS(SELECT FROM support_credits WHERE tenant=NEW.tenant AND order_id=NEW.order_id)
   THEN RAISE EXCEPTION '退款来源或金额不符'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER partial_check BEFORE INSERT OR UPDATE ON partial_refunds FOR EACH ROW EXECUTE FUNCTION guard_partial();
CREATE TRIGGER reversal_partial_check BEFORE INSERT ON order_reversals FOR EACH ROW EXECUTE FUNCTION guard_partial();
CREATE TRIGGER credit_partial_check BEFORE INSERT ON support_credits FOR EACH ROW EXECUTE FUNCTION guard_partial();

-- 根据成交时实际入账服务费按累计退款比例冲回，最后一笔补齐所有尾差。
CREATE TABLE partial_fee_returns (
 tenant uuid NOT NULL,fee uuid NOT NULL REFERENCES shop_fees(id),
 refund uuid PRIMARY KEY REFERENCES partial_refunds(id),cents bigint NOT NULL CHECK(cents>0)
);
CREATE INDEX partial_fee_history ON partial_fee_returns(fee);
ALTER TABLE partial_fee_returns ENABLE ROW LEVEL SECURITY;
CREATE POLICY partial_fee_scope ON partial_fee_returns FOR SELECT TO accthub_runtime
 USING(current_setting('accthub.tenant',true) IN ('system',tenant::text));
GRANT SELECT ON partial_fee_returns TO accthub_runtime;
DROP TRIGGER sale_fee_reverse ON order_reversals;
CREATE TRIGGER sale_fee_reverse AFTER INSERT ON order_reversals FOR EACH ROW
 WHEN (NOT NEW.via_parts) EXECUTE FUNCTION settle_shop_fee();
CREATE FUNCTION return_partial_fee() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
 SET search_path=pg_catalog,public,pg_temp AS $$
DECLARE f shop_fees%ROWTYPE; amount bigint;
BEGIN
 SELECT s.* INTO f FROM purchases p JOIN shop_fees s ON (s.branch,s.buyer,s.request_id)=(p.tenant,p.buyer,p.request_id)
 WHERE p.tenant=NEW.tenant AND p.id=NEW.order_id AND s.state='earned' AND s.cents>0 FOR UPDATE OF s;
 IF NOT FOUND THEN RETURN NEW; END IF;
 SELECT div(f.cents::numeric*sum(cents),f.basis)-coalesce((SELECT sum(cents) FROM partial_fee_returns WHERE fee=f.id),0)
 INTO amount FROM partial_refunds WHERE tenant=NEW.tenant AND order_id=NEW.order_id AND state='succeeded';
 IF amount>0 THEN
   INSERT INTO partial_fee_returns VALUES(f.tenant,f.id,NEW.id,amount);
   INSERT INTO ledger_entries(tenant,event,debit,credit,cents)
   VALUES(f.tenant,'partial_fee:'||NEW.id,'fee_income','wallet:'||f.agent,amount);
 END IF;
 RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION return_partial_fee() FROM PUBLIC;
CREATE TRIGGER partial_fee AFTER UPDATE OF state ON partial_refunds FOR EACH ROW
 WHEN (NEW.state='succeeded') EXECUTE FUNCTION return_partial_fee();
CREATE VIEW partial_ledger WITH(security_invoker=true) AS
 SELECT r.tenant,v.kind||':'||r.id AS event,v.debit,v.credit,v.cents
 FROM partial_refunds r JOIN purchases p ON p.tenant=r.tenant AND p.id=r.order_id
 LEFT JOIN checkout_payments x ON x.tenant=r.tenant AND x.request_id=r.payment
 CROSS JOIN LATERAL (VALUES
 ('partial_hold','partial_reserve','partial_pending',r.cents,true),
 ('partial_release','partial_pending','partial_reserve',r.cents,r.state<>'pending'),
 ('partial_wallet','sales','wallet:'||p.buyer,r.cents-r.channel,r.state='succeeded'),
 ('partial_channel','sales',x.provider||'_refund_pending',r.channel,r.state='succeeded'),
 ('partial_paid',x.provider||'_refund_pending',x.provider||'_clearance',r.channel,r.state='succeeded')
 ) v(kind,debit,credit,cents,required) WHERE v.required AND v.cents>0
 UNION ALL SELECT s.tenant,'partial_fee:'||r.refund,'fee_income','wallet:'||s.agent,r.cents
 FROM partial_fee_returns r JOIN shop_fees s ON s.id=r.fee AND s.tenant=r.tenant;
GRANT SELECT ON partial_ledger TO accthub_runtime;
ALTER TABLE portable_ledger DROP CONSTRAINT portable_ledger_event_check;
ALTER TABLE portable_ledger ADD CHECK(split_part(event,':',1) IN ('procure','wholesale','wholesale_cost','fee_hold','fee_earned','fee_released','fee_reversed','partnership','partial_fee'));
