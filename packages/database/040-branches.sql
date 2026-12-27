-- 开店凭据仅追加，记录发起代理、父租户、创建的独立租户及初始管理员。
CREATE TABLE branches (
 parent uuid NOT NULL,
 agent uuid NOT NULL,
 branch uuid NOT NULL UNIQUE,
 administrator uuid NOT NULL,
 created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 PRIMARY KEY (parent,agent),
 FOREIGN KEY (parent,agent) REFERENCES accounts (tenant,buyer),
 FOREIGN KEY (branch,administrator) REFERENCES accounts (tenant,buyer),
 CHECK (parent<>branch)
);
GRANT SELECT,INSERT ON branches TO accthub_runtime;
