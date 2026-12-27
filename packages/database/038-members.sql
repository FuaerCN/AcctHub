ALTER TABLE accounts ADD COLUMN suspended boolean NOT NULL DEFAULT false,
 ADD COLUMN action_version integer NOT NULL DEFAULT 0,
 ADD CHECK (role<>'admin' OR NOT suspended);
CREATE TABLE member_actions(
 tenant uuid NOT NULL, request_id uuid NOT NULL, actor uuid NOT NULL, buyer uuid NOT NULL,
 version integer NOT NULL, action text NOT NULL CHECK(action IN ('freeze','resume','revoke','credit','debit')),
 cents bigint NOT NULL CHECK(cents BETWEEN 0 AND 99999999),
 reason text NOT NULL CHECK(length(btrim(reason)) BETWEEN 1 AND 240),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,request_id), UNIQUE(tenant,buyer,version),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer),
 CHECK(actor<>buyer),CHECK((action IN ('credit','debit'))=(cents>0))
);
GRANT INSERT,SELECT ON member_actions TO accthub_runtime;
