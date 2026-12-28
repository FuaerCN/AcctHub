# 在线演示与部署

[打开演示商城](https://accthub-demo.gxszone.workers.dev) · [正式安装](postgres-store.md) · [本机模拟收银台](demo.md)

## 体验流程

1. 首页可切换列表、卡片和深浅主题。点击「登录 / 注册」一键登录「普通会员」，使用初始 50 元测试余额购买 Studio 或 Notes。待领取时可以退款，领取后可以查看原订单和资产。
2. 退出后在同一标签页选择「总管理员」，打开经营工作台核对订单，再切换「认证代理」查看分销入口。每个身份各有独立钱包。在买家身份加入 Notes 双人团，再切换「认证代理」参团即可成团。还可购买 Studio + Notes 套餐和 Canvas 限时秒杀。也可体验 Netflix 双人拼团。代理订单补扣、上游异常处理和风控设置在当前标签页内模拟，请勿输入真实个人资料。
3. 展开顶部的模拟充值区，选择 Stripe、Alipay、Epay 或 USDT。每个账号每种渠道每店可领取一次 ¥20 测试余额，重试不会重复入账。每店还提供一张 ¥10 兑换码，可一键兑换或复制到商城兑换框。所有渠道均由演示接口模拟，不需要扫码、转账、输入卡号或提供真实地址。
4. “重置演示”会退出当前账号、清除本页店铺种子，下次登录重新初始化。不同浏览器会话使用独立随机种子。复制标签页可能同时复制浏览器会话存储。
5. UTC 零点后上一个业务日的会话失效。新登录按日期进入新店，旧页面请退出重登。每日重置按日期惰性完成，无需定时唤醒数据库。重置不删除历史凭证，也不会接触自托管库。

## 运行边界

- 正式入口为 `apps/web/entry.tsx` 和 `apps/api/main.ts`，后台为 `apps/jobs/main.ts`。Docker 镜像不复制 `scripts/worker`，也不注册模拟登录接口。正式部署仍需自己创建管理员、配置数据密钥和商户。禁止在正式环境启用演示配置。
- 演示独立入口在 `scripts/worker`。页面使用与自托管相同的 Beta 2 入口，API 复用交易、履约、会话与复式账本模块。写操作仅放行模拟登录、退出、模拟充值、演示直付、兑换、报价、预检、普通购买、参团、套餐和特价下单、领取、退款、收藏和提醒偏好。真实注册、修改密码、资金渠道、采购、提现、密钥变更和外部通知不开放。
- Worker 每个请求最多使用一个 PostgreSQL 连接，请求结束关闭。演示构建关闭周期轮询，每次成功交易最多推进两次时间线任务。重试使用原订单请求号。页面静态资源和版本探针不访问 PostgreSQL。
- 每个 UTC 日最多创建 300 家演示店，每店最多发起 60 次下单尝试。数据库达到 400,000,000 字节后暂停创建新店。如需回收空间，先建立新的独立演示库，验证并切换后再由维护者处理旧库。禁止清空正式账本。

## 独立搭建

1. 使用 [Neon Free](https://neon.com/pricing) 新建专用项目，选择 PostgreSQL 16、数据库名 `accthub_demo`、0.25 CU 与空闲休眠。不要共用现有集群或使用真实业务数据。使用直连地址和校验证书的 TLS 连接运行迁移。数据库所有者必须能创建受限运行角色。
2. 在可信终端通过密钥管理工具注入所有者的 `DATABASE_URL` 和独立随机的 `STORE_RUNTIME_PASSWORD`，按[部署手册](postgres-store.md)运行 `pnpm run db:migrate`，再次执行确认新增零项。完成后移除本次环境变量。后续出现新迁移先在独立演示库执行，部署任务没有管理账号。
3. 使用 Workers Free 和独立的 workers.dev 子域。`wrangler.jsonc` 的 `placement.region` 指向演示库所在的 `aws:ap-southeast-1`，减少交易内多次查询的跨区延迟。更换数据库区域时一并修改。GitHub 仓库机密为 `CLOUDFLARE_ACCOUNT_ID`、仅允许本账号部署 Worker 的 `CLOUDFLARE_API_TOKEN` 以及 `DEMO_DATABASE_URL`。连接串使用 Neon 直连主机、`accthub_runtime`、运行口令和库名 `accthub_demo`，不带查询参数，Worker 对 Neon 强制 TLS。不要把所有者连接串交给 Worker。
4. 设置仓库变量 `PUBLIC_DEMO_URL` 为 `https://accthub-demo.<子域>.workers.dev`。没有该变量的派生仓库不会自动部署。主分支推送通过 CI 后，部署流程检查提交仍是主分支最新版本，依次发布 `accthub-demo-rc` 与 `accthub-demo`。两站共用独立演示库。距离 UTC 零点不足五分钟时，发布脚本等待跨日再核对主分支。每站连续六次确认就绪后再核对提交号、三角色、跨店隔离、交易重放、退款、领取和浏览器重置。预览失败时公开站保持原版本。公开站失败时检查日志并按已通过验证的版本回退。部署流程不创建 Release。
5. 仓库可能留有旧版 Wrangler 构建缓存。使用 `pnpm run demo:build` 和仓库工作流显式指定 `wrangler.jsonc`。不要在旧构建目录直接执行默认发布命令。

## 验证与额度

按[开发说明](../README.md)安装固定工具链。运行 `pnpm run check` 串行验证两种构建。单独回归时先执行 `pnpm run build`、`pnpm run demo:build`，再运行 `pnpm run test:worker`。使用本机 Docker 的 PostgreSQL 16、Wrangler 本地运行时和 Chromium，不依赖线上机密。

[Workers Free](https://developers.cloudflare.com/workers/platform/limits/) 和 [Neon Free](https://neon.com/docs/introduction/plans) 有独立额度。容量取决于访问、计算时长、存储和出站流量。超出额度可能暂停服务。此配置不购买额外额度。线上演示不作为生产容量、可用性或真实资金验收依据。
