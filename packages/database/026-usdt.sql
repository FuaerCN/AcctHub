-- 数量以万分之一 USDT 记录，汇率以万分之一人民币/USDT 记录。
CREATE TABLE usdt_topups(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 tenant uuid NOT NULL,
 buyer uuid NOT NULL,
 request_id uuid NOT NULL,
 network text NOT NULL CHECK(network IN ('TRC20','ERC20','BEP20')),
 address text NOT NULL, contract text NOT NULL,
 required integer NOT NULL CHECK(required>0),
 units bigint NOT NULL CHECK(units>0),
 rate bigint NOT NULL CHECK(rate>0),
 cents bigint NOT NULL CHECK(cents>0 AND cents=round(units::numeric*rate/1000000)),
 created_at timestamptz NOT NULL DEFAULT transaction_timestamp(),
 expires_at timestamptz NOT NULL DEFAULT transaction_timestamp()+interval '20 minutes',
 state text NOT NULL DEFAULT 'open' CHECK(state IN ('open','review','paid','rejected')),
 hash text, event_index integer, confirmations integer, transferred_at timestamptz,
 reviewer uuid, reviewed_at timestamptz, reason text,
 UNIQUE(tenant,buyer,request_id),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,reviewer) REFERENCES accounts(tenant,buyer),
 CHECK(reviewer<>buyer),
 CHECK((hash IS NULL)=(state='open')),
 CHECK((reviewer IS NOT NULL)=(state IN ('paid','rejected'))),
 CHECK((reviewed_at IS NOT NULL)=(state IN ('paid','rejected'))),
 CHECK(state<>'paid' OR (event_index IS NOT NULL AND event_index>=0 AND confirmations IS NOT NULL
  AND confirmations>=required AND transferred_at IS NOT NULL AND transferred_at>=date_trunc('second',created_at) AND transferred_at<expires_at))
);
CREATE UNIQUE INDEX usdt_once ON usdt_topups(network,hash,event_index) WHERE state='paid';
CREATE INDEX usdt_pending ON usdt_topups(network,address,units,expires_at);
GRANT SELECT,INSERT,UPDATE(state,hash,event_index,confirmations,transferred_at,reviewer,reviewed_at,reason)
 ON usdt_topups TO accthub_runtime;
