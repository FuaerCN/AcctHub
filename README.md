![AcctHub](docs/assets/hero-banner.png)

# AcctHub

多租户数字商品商城。React 前端、Node.js API 和后台任务共用一套业务模块，PostgreSQL 保存交易、库存、复式账本及待处理任务。

买家可从[收银台](docs/checkout.md)核对支付、交付与退款，在[资产中心](docs/assets.md)管理临期服务。商家可从[经营工作台](docs/desk.md)追踪异常和订单贡献，通过[供应管理](docs/supply.md)追溯批次与安排补货。

[文档目录](docs/README.md) · [贡献指南](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [版本变化](CHANGELOG.md) · [Apache-2.0](LICENSE)

## 从源码自部署

主分支包含完整的商城、管理后台、代理中心、API、任务进程和数据库迁移。直接克隆或从 GitHub 下载源码即可构建，无需额外仓库或云服务账号。准备支持 Linux 容器的 Docker 和 Compose v2，首次构建需要联网。

```shell
git clone https://github.com/GXSZone/AcctHub.git
cd AcctHub
```

首次安装请使用空数据卷，确认没有同名 `accthub-pg` 项目。选择一组命令逐条执行，出错时停止。将 `admin@example.org` 换成自己的邮箱，管理员密码需 12 至 128 个字符。初始化只创建一次 `.env`，请单独备份该文件，升级时沿用原密钥。

### Windows PowerShell 7

```powershell
docker run --rm --network none -v "${PWD}:/install" -w /install node:24.19.0-bookworm-slim node scripts/selfhost/init.mjs
docker compose -f compose.postgres.yaml up -d --build --wait
$env:ACCT_ADMIN_PASSWORD = Read-Host -MaskInput '管理员密码'
try {
  docker compose -f compose.postgres.yaml exec -T -e ACCT_ADMIN_PASSWORD api node packages/identity/create-tenant.ts main admin@example.org
} finally {
  Remove-Item Env:ACCT_ADMIN_PASSWORD
}
```

### Linux 或 macOS Bash

```bash
docker run --rm --network none --user "$(id -u):$(id -g)" -v "$PWD:/install" -w /install node:24.19.0-bookworm-slim node scripts/selfhost/init.mjs
docker compose -f compose.postgres.yaml up -d --build --wait
read -rsp '管理员密码 ' ACCT_ADMIN_PASSWORD
export ACCT_ADMIN_PASSWORD
docker compose -f compose.postgres.yaml exec -T -e ACCT_ADMIN_PASSWORD api node packages/identity/create-tenant.ts main admin@example.org
unset ACCT_ADMIN_PASSWORD
```

访问 [本机商城](http://127.0.0.1:3100/?shop=main) 登录管理员。对外开放前阅读[部署与首次开店](docs/postgres-store.md)和[安全策略](SECURITY.md)。可选用[发布页](https://github.com/GXSZone/AcctHub/releases)的自托管 ZIP，按同页 `SHA256SUMS` 校验后使用包内安装说明。

## 界面预览

[在线体验](https://accthub-demo.gxszone.workers.dev)由维护者独立运行。以下为示例店铺截图，自部署从空库开始，不预置账号或商品。

| 商城首页 · 暖色列表                                                                     | 英文商城 · 深色卡片                                                                       |
| --------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| [![商城首页](docs/assets/shot-storefront.png)](docs/assets/shot-storefront.png)         | [![深色卡片](docs/assets/shot-storefront-dark.png)](docs/assets/shot-storefront-dark.png) |
| 商品详情与购买确认                                                                      | 商家经营工作台                                                                            |
| [![商品详情](docs/assets/shot-product-detail.png)](docs/assets/shot-product-detail.png) | [![经营工作台](docs/assets/shot-admin-overview.png)](docs/assets/shot-admin-overview.png) |

| 双人拼团                                                                                    | 移动端商城                                                                |
| ------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [![双人拼团](docs/assets/shot-product-groupbuy.png)](docs/assets/shot-product-groupbuy.png) | [![移动端商城](docs/assets/shot-mobile.png)](docs/assets/shot-mobile.png) |

## 版本与安装方式

本分支提供 PostgreSQL 16 版，当前候选版本为 `v1.0.0-rc.1`。已发布的 `v0.1.0-beta.2` 使用旧架构。两者的账户、资金、订单和部署方式不互通。首次使用请从同一标签或提交获取应用与文档。已有店铺先阅读[切换与回退指南](docs/release.md)。

## 首次使用

普通商品默认支持游客用邮箱直接下单。先配置可用的外部支付渠道，再按需调整全站、分站与商品规则。参见[游客购买、查单与历史订单关联](docs/guest.md)。

准备 Docker Compose，按[部署与首次开店](docs/postgres-store.md)配置独立数据库密码、卡密密钥、验证器密钥和首位管理员。

1. 管理员创建商品、设置成本和售价、补库存，再预检并上架。
2. 买家在[收银台](docs/checkout.md)使用钱包、在线付款或混合支付。可按商品选择即时交付或手动领取，审核优先。
3. 在[经营工作台](docs/desk.md)处理异常和查账，在[供应页](docs/supply.md)管理批次，买家可在[资产中心](docs/assets.md)续费、领取和下载。
4. 配置[购买表单](docs/forms.md)后，检查普通购买、活动和分销是否能提交交付信息。提供私有下载时，按[归档手册](docs/archive.md)在空库和新目录中演练恢复。

[密钥、渠道与日结核对](docs/integrations.md) · [验收记录与限制](docs/review.md)

## 订单与售后

开启订单邮件后，交付通知会按成交订单核对收件地址。游客无需注册即可接收通知。查单凭证和领取内容请在商城中保管。支付记录可直接展开订单详情，迟到款和重复付款可核对独立退款进度及处理时间。

- 游客在查单页打开订单详情，会员也可从个人中心的购买记录展开详情。时间线只展示已有记录。付款到账、成交、审核和领取分别记录，售后会展示回复、换货和关闭时间。
- 外部支付显示“退款已发起”时，需继续查看退款进度。未用于成交的款项也可在游客查单页核对。会员可在购买记录中查看退款、资产、通知和商品提醒。再次购买会按原商品规格进入当前商品页，价格和库存以重新结算为准。
- 管理员可从概览查看经营与异常，从订单处理发货审核，从商品查看库存和交付规则，从财务核对账单和退款。各面板在展开时加载。

订阅资产可在当前页选择 2 至 10 项批量续费，统一从钱包扣款。需要填写购买表单的商品请逐项续费。价格、规则或库存变化导致任一项无法续费时整批回滚。付款结果不明时请在原页面重试核对，避免新建订单。

## 店铺经营

- 供货市场可分别预览标题、分类、描述和排序。选择一次同步只复制当前值，选择持续跟随后，有效协议内的上游更新会同步到本店。自行改成不同值时该字段停止跟随。重要变更仍按店铺审核规则处理，迁出时解除跟随。
- 站点管理支持批量设定同一售价（最小货币单位），不会同时切换上下架。改价前核对原价、新价和成本，存在受限商品、进行中的拼团或低于成本的改动时整批拒绝。定时上下架使用浏览器本地时间，到期由后台任务重新检查权限及商品版本。
- 财务概览与期间报告共用收入、佣金与费用口径。混合支付部分退款只按渠道实际退回的份额对账，钱包退回单独入账。

经营分析按 UTC 日汇总商品详情加载次数，不保存访客标识。浏览和发起订单是独立计数，直接购买、重复访问或浏览器拦截统计请求都会影响比较。首发卡平均在库天数按首发批次入库至购买计算，仅统计已领取且未冲销的订单，换卡不会重置起点。该指标与财务库存周转率口径不同。

## 开发与验收

使用 Node.js 24.19.0、pnpm 10.34.9 和 Docker，确保能启动 PostgreSQL 16 容器。

```powershell
pnpm install --frozen-lockfile
pnpm exec playwright install chromium firefox webkit
pnpm run check
```

可用 `pnpm run check:static` 快速检查格式、类型、模块依赖、翻译和仓库规范，再用 `pnpm run test:unit` 验证纯业务逻辑和工程脚本。提交前执行上面的完整检查，覆盖生产构建、临时库迁移重放、交易集成测试、空库安装与[浏览器回归](docs/browser.md)。

## 运行隔离实验

在 Windows 上使用 PowerShell 7 串行启动所需实验。以下三组依次检查双实例和密钥热更新、独立模拟渠道、网络分区和主备切换。

```powershell
./scripts/lab/serial.ps1 -Tests stack,channels,failover
```

启动条件和全部实验见[隔离实验手册](scripts/lab/README.md)。本机演练只使用合成数据。生产切换前仍需独立验证渠道、托管设备与跨站恢复。

### 多店经营与供货

- **套餐与岗位**。在平台服务费的套餐范围设置在售商品和员工岗位上限。留空不限，零禁止新增。套餐允许外采后仍需平台授权。同一会员可接受多个岗位，每个登录会话只启用一个。撤销岗位会结束该会员所有会话。
- **站点管理**。品牌、主题、公告和搜索信息可预览最近 20 次修改前的版本。恢复会创建新版本。商品批量上下架支持本地时间预约，到期后再次核对版本、库存与操作人资格。若商品已修改，请重新预览。管理界面可取消待执行批次。
- **供货**。签约检查规格和实物配额。开售还需核对各级采购账户与资金，只有首层可按规则切换代收。会员价、店券会改变收款判断，下单前请核对收款方。排序可独立同步，外采可逐单允许明确拒单后切换一次同价来源，结果未知时只查原单。
- **核算**。按扣除店铺赠金、成本、服务费及预计渠道费后的毛利计算分佣或邀请奖励。分次退款按累计比例冲回，最后一笔补足尾差。迁出前需清理待执行上下架任务及非零店间往来。渠道费配置和核对口径见[关账说明](docs/closing.md)。

默认只允许一级代理，每位代理可开一家店。允许分店继续发展下级时，在代理管理中单独设置额外开店层数。主站管理员可以按代理调整开店额度，降额只限制新增。切换分店时选择具体店铺并使用该店凭据。每家店分别管理域名、商品、订单和售后。新分店第一次上架商品默认需要审批，主站可选择重要变更复审、免审或停用。复制商品只创建草稿，库存、卡密与文件权益不随商品复制。

- 即时许可代销在买家付款前预留采购款与源库存，取消或超时自动释放。审核通过后可以重试交付，只核销原采购单。
- 供应商开放预购后，代理可将普通无期限卡密按批次购入指定分店。目标规格的成本须与采购单价一致。收货后分店独立销售，售出时不重复采购。
- 分店默认禁止外采，须按店授权。外采结果未知时后台只查询原单。明确未受理后，店主可在同一绑定和成本上限内选择备选来源。
- 不允许平台垫资补贴亏损订单。店券、赠金由本店承担，扣除服务费后的实付不得低于商品成本。平台服务费默认零，依次优先采用商品、店铺、套餐和平台规则。固定金额与比例可叠加并设上限。计费以扣除优惠及赠金后的商品实付为准，充值和预购不计费。下单冻结，交付转收入，取消释放，整单冲正沿用原交易金额。

从空库安装时先执行数据库迁移。配置与验证见[分店验收步骤](docs/classic.md)。

### 跨店合作与独立迁移

供货市场支持指定合作店铺。供货方选择即时授权商品，约定供货价、数量、有效期和转供层数，对方确认后创建独立销售规格。默认禁止再次转供。签约不改变店铺上级，解除只阻止新单。涉及额外私有文件权益的商品不参与此类授权。已有普通卡密商品可另行开通批量预购。

在供货市场的采购退款区，采购店可按供货单申请整笔退采购款。供货方确认后仅冲回该层的采购金额，不恢复已交付库存，也不自动退款给消费者。迁出店铺前须完成待处理的采购退款。

代理工作台按店列出采购冻结、服务费冻结和累计冲回。可用经营余额由同一代理名下的店铺共用，累计冲回已经计入余额。跨账套供货产生应收与应付记录。在供货市场的「店间结算」核对金额，付款方完成外部转账后登记流水号，收款方确认到账再冲销双方往来。系统不会自动发起银行转账。

供货市场可逐项对比并同步商品名、分类和详情。销售配额与自有库存分开核算，店铺可售数量受整条供货链限制。

购物车按收款主体分组，逐件支付和取消。平台代收须为分店配置独立授权的支付宝商户。已领取订单可在支持的渠道按原支付比例分次退款，详见[收款配置与退款](docs/postgres-store.md#分店收款与原路退款)。

迁出时先处理在途交易并停止写入，使用[单店迁移工具](scripts/portable/README.md)导入同一版本的独立空库。目标环境使用独立密钥和管理员凭据，重新配置收款、域名和供货关系。不要将整库备份交给单个店铺。
