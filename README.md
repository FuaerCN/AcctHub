![AcctHub](docs/assets/hero-banner.png)

# AcctHub

多租户数字商品商城。React 前端、Node.js API 和后台任务共用一套业务模块，PostgreSQL 保存交易、库存、复式账本及待处理任务。

买家可从[收银台](docs/checkout.md)核对支付、交付与退款，在[资产中心](docs/assets.md)管理临期服务。商家可从[经营工作台](docs/desk.md)追踪异常和订单贡献，通过[供应管理](docs/supply.md)追溯批次与安排补货。

[文档目录](docs/README.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [版本变化](CHANGELOG.md) · [Apache-2.0](LICENSE)

## 下载自托管版

在[版本发布页](https://github.com/GXSZone/AcctHub/releases)选择 `AcctHub-v…-selfhost.zip`，用同页 `SHA256SUMS` 核对摘要，解压后按包内 README 操作。首次构建需要 Docker Compose 和网络连接。包内包含编译后的正式商城和服务端运行文件，首次安装自行创建管理员。GitHub 自动生成的 Source code 是完整开发仓库，含演示、测试与工程工具。

## 在线体验

[打开演示商城](https://accthub-demo.gxszone.workers.dev) · [演示部署与限制](docs/worker-demo.md)

打开「登录 / 注册」，一键登录普通会员、认证代理或总管理员。演示站支持四渠道模拟充值、兑换码、双人拼团、套餐和限时秒杀，全程使用测试余额，按 UTC 日期隔离数据。自托管版使用独立的正式登录、完整 API、任务进程和自有 PostgreSQL 数据库，安装时不会生成演示账号。

## 界面预览

下面的截图来自本地 Worker 和独立 PostgreSQL 演示库的浏览器实测。演示商品、标签和余额只用于体验，不代表实际服务或可交付的第三方账号。

| 商城首页 · 暖色列表                                                                     | 英文商城 · 深色卡片                                                                       |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [![商城首页](docs/assets/shot-storefront.png)](docs/assets/shot-storefront.png)         | [![深色卡片](docs/assets/shot-storefront-dark.png)](docs/assets/shot-storefront-dark.png) |
| 商品详情与购买确认                                                                      | 商家经营工作台                                                                            |
| [![商品详情](docs/assets/shot-product-detail.png)](docs/assets/shot-product-detail.png) | [![经营工作台](docs/assets/shot-admin-overview.png)](docs/assets/shot-admin-overview.png) |
| 演示身份快捷登录                                                                        | 代理中心                                                                                  |
| [![演示登录](docs/assets/shot-demo-login.png)](docs/assets/shot-demo-login.png)         | [![代理中心](docs/assets/shot-agent-portal.png)](docs/assets/shot-agent-portal.png)       |

| 双人拼团                                                                                    | 移动端商城                                                                |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [![双人拼团](docs/assets/shot-product-groupbuy.png)](docs/assets/shot-product-groupbuy.png) | [![移动端商城](docs/assets/shot-mobile.png)](docs/assets/shot-mobile.png) |

## Beta 2 界面与发布分离

`apps/web/classic` 是自托管与演示站共用的 Beta 2 商城入口。运行 `pnpm run test:classic` 会依次检查空库安装、正式登录和演示站三种身份。模拟登录与渠道仅用于演示构建。浏览器回归覆盖管理员和代理导航、补扣演示、余额购买与退款重购，页面加载测试不覆盖全部写操作。自托管压缩包只包含正式构建、服务端和部署所需文件。详见[分店代销、渠道与验收边界](docs/classic.md)。

## 版本与安装方式

本分支提供 PostgreSQL 16 版，当前候选版本为 `v1.0.0-rc.1`。已发布的 `v0.1.0-beta.2` 使用旧架构。两者的账户、资金、订单和部署方式不互通。首次使用请从同一标签或提交获取应用与文档。已有店铺先阅读[切换与回退指南](docs/release.md)。

## 首次使用

准备 Docker Compose，按[部署与首次开店](docs/postgres-store.md)配置独立数据库密码、卡密密钥、验证器密钥和首位管理员。只在隔离环境使用演示数据。

1. 管理员创建商品、设置成本和售价、补库存，再预检并上架。
2. 买家在[收银台](docs/checkout.md)使用钱包、在线付款或混合支付。可按商品选择即时交付或手动领取，审核优先。
3. 在[经营工作台](docs/desk.md)处理异常和查账，在[供应页](docs/supply.md)管理批次，买家可在[资产中心](docs/assets.md)续费、领取和下载。
4. 配置[购买表单](docs/forms.md)后，检查普通购买、活动和分销是否能提交交付信息。提供私有下载时，按[归档手册](docs/archive.md)在空库和新目录中演练恢复。

[密钥、渠道与日结核对](docs/integrations.md) · [本机演示收银台](docs/demo.md) · [验收记录与限制](docs/review.md)

## 开发与验收

使用 Node.js 24.19.0、pnpm 10.34.9 和 Docker，确保能启动 PostgreSQL 16 容器。

```powershell
pnpm install --frozen-lockfile
pnpm exec playwright install chromium firefox webkit
pnpm run check
```

可用 `pnpm run check:static` 快速检查格式、类型、模块依赖、翻译和仓库规范，再用 `pnpm run test:unit` 验证纯业务逻辑和工程脚本。提交前执行上面的完整检查，覆盖生产构建、临时库迁移重放、交易集成测试、演示流程与[浏览器回归](docs/browser.md)。

## 运行隔离实验

在 Windows 上使用 PowerShell 7 串行启动所需实验。以下三组依次检查双实例和密钥热更新、独立模拟渠道、网络分区和主备切换。

```powershell
./scripts/lab/serial.ps1 -Tests stack,channels,failover
```

启动条件和全部实验见[隔离实验手册](scripts/lab/README.md)。本机演练只使用合成数据。生产切换前仍需独立验证渠道、托管设备与跨站恢复。
