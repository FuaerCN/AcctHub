# AcctHub

多租户数字商品商城。React 前端、Node.js API 和后台任务共用一套业务模块，PostgreSQL 保存交易、库存、复式账本及待处理任务。

## 首次使用

准备 Docker Compose，按[部署与首次开店](docs/postgres-store.md)配置独立数据库密码、卡密密钥、验证器密钥和首位管理员。只在隔离环境使用演示数据。

1. 管理员创建商品、设置成本和售价、补库存，再预检并上架。
2. 买家选规格，余额不足时先充值。返回后确认购买，订单预留库存。待审核时可退款，放行后领取。
3. 在管理页处理订单与售后，在财务页核对钱包、销售、佣金和异常记录。

这是全新安装入口。没有旧协议适配、旧会话复用或历史余额导入。存量资金和未结订单须单独核对。切换前请阅读[功能与流程对照](docs/features.md)。

[密钥、渠道与日结核对](docs/integrations.md) · [本机演示收银台](docs/demo.md) · [验收与评分](docs/review.md)

## 开发与验收

使用 Node.js 24.19.0、pnpm 10.34.9 和 Docker，确保能启动 PostgreSQL 16 容器。

```powershell
pnpm install --frozen-lockfile
pnpm exec playwright install chromium firefox webkit
pnpm run check
```

全量检查含 Biome、TypeScript、模块依赖、五语主词典、单测、站点入口、生产构建、临时库迁移重放、集成测试和[多浏览器回归](docs/browser.md)。只跑浏览器可用 `pnpm run test:e2e`。外部服务使用模拟响应。

自动选主与多站部署见[数据库仲裁](docs/quorum.md)和[双站接管](docs/regions.md)。密钥与灾备见[托管发布](docs/custody.md)及[独立归档](docs/archive.md)。

执行 `pnpm run test:stack` 验证双实例、内网 HTTPS 和密钥热更新，`pnpm run test:channels` 验证独立模拟服务，`pnpm run test:failover` 验证网络分区与数据库切换，`pnpm run test:resilience 3600` 进行一小时并发交易和冷恢复。各项均使用临时容器与合成数据，详见[隔离实验](scripts/lab/README.md)与[验收报告](docs/review.md)。

- [密钥轮换](docs/keys.md) · [关账](docs/closing.md) · [提现网关](docs/payout.md)
- [架构与工程边界](docs/architecture.md) · [接口参考](docs/api-reference.md) · [运维与巡检](docs/operations.md)
- [HTTPS 域名入口](docs/postgres-edge.md) · [上游采购](packages/upstream/README.md) · [业务回调](packages/hooks/README.md) · [第三方登录](packages/oidc/README.md)
- [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [Apache-2.0](LICENSE)
