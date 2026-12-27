-- 每个事件是一借一贷的人民币凭证。两条分录共用同一个正整数分值，无法单边过账。
CREATE TABLE ledger_entries (
    tenant text NOT NULL CHECK (btrim(tenant) <> ''),
    event text NOT NULL CHECK (btrim(event) <> ''),
    debit text NOT NULL CHECK (btrim(debit) <> ''),
    credit text NOT NULL CHECK (btrim(credit) <> ''),
    cents bigint NOT NULL CHECK (cents > 0),
    posted_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (tenant, event),
    CHECK (debit <> credit)
);

CREATE VIEW ledger_lines AS
    SELECT tenant, event, debit AS account, -cents AS delta FROM ledger_entries
    UNION ALL
    SELECT tenant, event, credit AS account, cents AS delta FROM ledger_entries;

CREATE TABLE ledger_balances (
    tenant text NOT NULL,
    account text NOT NULL,
    cents bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (tenant, account),
    CONSTRAINT ledger_wallet_nonnegative CHECK (account NOT LIKE 'wallet:%' OR cents >= 0)
);

CREATE FUNCTION ledger_refuse_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '已入账凭证只能通过新增冲正凭证调整';
END;
$$;

CREATE TRIGGER ledger_immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON ledger_entries
FOR EACH STATEMENT EXECUTE FUNCTION ledger_refuse_change();

-- 按统一顺序获取两侧账户的写锁。先创建零余额账户，避免在冲突判断前检查负的增量。
CREATE FUNCTION ledger_apply() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    target text;
BEGIN
    FOR target IN SELECT name FROM (VALUES (NEW.debit), (NEW.credit)) AS accounts(name) ORDER BY name COLLATE "C"
    LOOP
        INSERT INTO ledger_balances(tenant, account) VALUES (NEW.tenant, target)
            ON CONFLICT (tenant, account) DO NOTHING;
        UPDATE ledger_balances
        SET cents = cents + CASE WHEN target = NEW.credit THEN NEW.cents ELSE -NEW.cents END
        WHERE tenant = NEW.tenant AND account = target;
    END LOOP;
    RETURN NEW;
END;
$$;

CREATE TRIGGER ledger_project AFTER INSERT ON ledger_entries
FOR EACH ROW EXECUTE FUNCTION ledger_apply();
