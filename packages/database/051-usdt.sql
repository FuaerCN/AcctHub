-- 自动入账以链上付款地址为凭据，不能伪造人工审核人。
DO $$
DECLARE old_name text;
BEGIN
 SELECT conname INTO STRICT old_name FROM pg_constraint
 WHERE conrelid='usdt_topups'::regclass AND contype='c'
 AND pg_get_constraintdef(oid) LIKE '%reviewer IS NOT NULL%';
 EXECUTE format('ALTER TABLE usdt_topups DROP CONSTRAINT %I',old_name);
END $$;
ALTER TABLE usdt_topups
 ADD COLUMN automatic boolean NOT NULL DEFAULT false,
 ADD COLUMN payer text,
 ADD COLUMN source text NOT NULL DEFAULT 'fixed' CHECK(source IN ('fixed','coingecko')),
 ADD COLUMN next_check timestamptz NOT NULL DEFAULT clock_timestamp(),
 ADD COLUMN checks integer NOT NULL DEFAULT 0,
 ADD CHECK((payer IS NOT NULL)=(state='paid' AND automatic)),
 ADD CHECK((reviewer IS NOT NULL)=(state='rejected' OR (state='paid' AND NOT automatic))),
 ADD UNIQUE(tenant,id,buyer,cents,network);
GRANT UPDATE(payer,next_check,checks) ON usdt_topups TO accthub_runtime;
CREATE INDEX usdt_chain_due ON usdt_topups(next_check,id) WHERE state='review' AND automatic;

CREATE TABLE usdt_returns (
 topup uuid PRIMARY KEY, tenant uuid NOT NULL, buyer uuid NOT NULL, actor uuid NOT NULL,
 cents bigint NOT NULL, network text NOT NULL, origin text NOT NULL,
 state text NOT NULL DEFAULT 'unknown' CHECK(state IN ('unknown','paid','failed')),
 hash text, event_index integer, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 resolved_at timestamptz, next_check timestamptz NOT NULL DEFAULT clock_timestamp()+interval '30 seconds',
 checks integer NOT NULL DEFAULT 0,
 FOREIGN KEY(tenant,topup,buyer,cents,network) REFERENCES usdt_topups(tenant,id,buyer,cents,network),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 CHECK(actor<>buyer),
 CHECK((state='unknown')=(resolved_at IS NULL)),
 CHECK((state='paid')=(hash IS NOT NULL)), CHECK((state='paid')=(event_index IS NOT NULL)),
 UNIQUE(network,hash,event_index)
);
CREATE INDEX usdt_return_due ON usdt_returns(next_check,topup) WHERE state='unknown';
GRANT SELECT,INSERT,UPDATE(state,hash,event_index,resolved_at,next_check,checks) ON usdt_returns TO accthub_runtime;
