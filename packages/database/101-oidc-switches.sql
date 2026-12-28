-- 发行方和凭据来自部署端。按租户与来源单独保存登录开关，禁用不删除绑定。
CREATE TABLE oidc_switches (
 tenant uuid NOT NULL,origin text NOT NULL,enabled boolean NOT NULL,actor uuid NOT NULL,
 version integer NOT NULL CHECK(version>0),PRIMARY KEY(tenant,origin),
 FOREIGN KEY(tenant,actor) REFERENCES accounts(tenant,buyer)
);
GRANT SELECT,INSERT,UPDATE ON oidc_switches TO accthub_runtime;
