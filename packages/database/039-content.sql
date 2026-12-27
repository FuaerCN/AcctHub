-- 每次发布、修改、撤下均保留操作者与完整版本。
CREATE TABLE shop_articles (
 tenant uuid NOT NULL, id uuid NOT NULL,
 version integer NOT NULL CHECK(version > 0),
 actor uuid NOT NULL,
 kind text NOT NULL CHECK(kind IN ('notice','help')),
 title text NOT NULL CHECK(length(btrim(title)) BETWEEN 1 AND 120),
 body text NOT NULL CHECK(length(btrim(body)) BETWEEN 1 AND 8000),
 published boolean NOT NULL,
 changed_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,id,version),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT INSERT,SELECT ON shop_articles TO accthub_runtime;

CREATE TABLE restock_alerts (
 tenant uuid NOT NULL, buyer uuid NOT NULL, sku uuid NOT NULL,
 lang text NOT NULL CHECK(lang IN ('zh-CN','zh-TW','en','ja','ko')),
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY(tenant,buyer,sku),
 FOREIGN KEY(tenant,buyer) REFERENCES accounts(tenant,buyer),
 FOREIGN KEY(tenant,sku) REFERENCES offers(tenant,sku)
);
CREATE INDEX restock_due ON restock_alerts(created_at,tenant,sku);
GRANT SELECT,INSERT,DELETE,UPDATE(lang) ON restock_alerts TO accthub_runtime;
ALTER TABLE mail_outbox DROP CONSTRAINT mail_outbox_kind_check,
 ADD CHECK(kind IN ('registered','reset','changed','guest','restock'));
