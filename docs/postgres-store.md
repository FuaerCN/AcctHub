# 方案 B 商城

使用独立 PostgreSQL 16 集群。API、任务进程和迁移器来自同一镜像。独立账号、会话和交易契约，禁止读取 D1、双写或把旧余额直接当作新系统期初余额。项目根目录的 Workers 部署流程仍指向旧系统。

## 首次开店

通过密钥管理工具分别注入 STORE_PASSWORD、STORE_RUNTIME_PASSWORD、STORE_CARD_KEY、STORE_MFA_KEY，四者各用不同的 32 字节随机数编码成 64 位十六进制。保管卡密与验证器密钥及数据库备份，重建容器时不要重新生成。另将首位管理员密码注入 ACCT_ADMIN_PASSWORD，长度 12 至 128 字符。不要将密钥写进仓库。

```powershell
docker compose -f compose.postgres.yaml up -d --build
docker compose -f compose.postgres.yaml exec -T -e ACCT_ADMIN_PASSWORD api node packages/identity/create-tenant.ts main admin@example.org
Remove-Item Env:ACCT_ADMIN_PASSWORD
```

把示例邮箱替换为管理员邮箱。访问 [主店](http://127.0.0.1:3100/?shop=main) 登录。管理页先建商品草稿、补库存再上架。用独立会员账号兑换测试码验收购买、未领取退款和领取后的售后。严禁在真实账套中发放测试余额。关闭服务用 `docker compose -f compose.postgres.yaml down`，保留数据库卷。

迁移器在单事务内持锁核对有序 SQL 和摘要，阻止迁移缺失、降级、改写。只有迁移器使用数据库管理账号。运行角色禁止直接修改账本余额投影。升级前先备份，在独立集群演练还原和对账。旧演示卷不适用于此入口。

## 可选集成

对外服务需配置 HTTPS 反向代理，保留原始 Host 并限制允许的域名。SITE_HOSTS 为小写域名到店铺标识的 JSON 对象，例如 `{"shop.example.org":"main"}`。未映射的主站可选择店铺。STORE_ORIGIN 为收银台返回的 HTTPS 站点源。以下收银台配置由整个实例共用，多商户独立收款不能使用这套配置代替。

| 渠道      | 配置                                                                   | 接收通知                  |
| --------- | ---------------------------------------------------------------------- | ------------------------- |
| Stripe    | STRIPE_SECRET_KEY、STRIPE_WEBHOOK_SECRET                               | POST /api/webhooks/stripe |
| 支付宝    | ALIPAY_APP_ID、ALIPAY_SELLER_ID、ALIPAY_PRIVATE_KEY、ALIPAY_PUBLIC_KEY | POST /api/webhooks/alipay |
| 易支付 V2 | EPAY_ORIGIN、EPAY_PID、EPAY_PRIVATE_KEY、EPAY_PUBLIC_KEY               | GET /api/webhooks/epay    |

UPSTREAM_SOURCES 是上游数组，每项包含本地 tenant UUID、来源 id、HTTPS origin 和上游分销 key。响应丢失时先核对原采购，不要直接切换供应商重复下单。

邮件功能需设置 RESEND_API_KEY、MAIL_FROM 和独立的 64 位十六进制 STORE_MAIL_KEY。注册通知、找回码与改密通知由任务进程投递。启用两步验证的账号找回时仍需验证器或恢复码。邀请链接在个人中心生成，会员邀请仅统计来源。管理员可按基点设置代理邀请的毛利分成，为零时不创建新分佣关系。

USDT_NETWORKS 默认空数组。每个配置项必须提供 network（TRC20、ERC20 或 BEP20）、收款 address、代币 contract、最低 confirmations 和四位小数的人民币汇率字符串 cnyRate。用户按报价提交转账凭证，管理员须独立核实链上交易、付款归属和确认数，人工录入事件序号与区块时间。系统不连接链节点，不自动确认。不得仅凭用户提交的哈希入账。

GET /readyz 检查数据库连接、运行角色和关键账本权限，返回 503 时不应接入流量。该检查不覆盖外部渠道与后台任务的可用性。

管理页可按店铺暂停新订单、上游采购、提现申请与审批。暂停与恢复均须记录原因，同一版本仅允许一次变更。已提交的订单可以重试或退款，已批准且实际完成的打款仍须记账。此开关不撤回已向上游发出的请求，不阻断充值回调。

启用邮件后，游客使用一次性邮箱码进入同一店铺购买，无需预设密码。验证成功后才创建会员记录，同一邮箱可查回原有订单。游客在个人页再次验证邮箱设置密码后，改用常规登录。第三方登录需先绑定，配置见 [OIDC 部署](../packages/oidc/README.md)。

五语文案可手动录入。LOCALE_AI 可按店铺标识设置 url、key、model。管理员主动生成草稿时向指定 HTTPS 网关提交 model、task（translate 或 polish）、locale 及 source 中的 title、category、description，使用 Bearer 鉴权。网关返回同结构的三个文案字段，人工审核发布。源文案更改会撤回旧译文。

Stripe 已到账充值支持整笔原路退款。管理员填写原因，系统先冻结等额钱包余额，余额不足时不发送退款请求。未知结果只查单，超过 24 小时由巡检提示。核对失败终态后解冻，未查到渠道记录的款项仍需人工核实。报表分列充值总额和原路退款。

## 验收

使用项目固定的 Node、pnpm 和 Docker，安装锁定依赖和 Playwright Chromium 后运行 `pnpm run test:pg`。脚本启动临时数据库，连续执行两轮迁移，运行 PostgreSQL 集成测试，再以受限账号运行浏览器流程，最后移除临时容器。支付、上游与通知测试使用模拟外部服务。另执行 `pnpm run check` 检查仓库级约束。

## 替换边界

新版已覆盖多租户注册、两步验证、站点展示、商品及库存、阶梯价与限时价、口令与选号、组合与拼团、优惠券、充值和兑换、订单、领取、退款、质保、代理佣金与提现、分销接口、上游采购、财务报表与对账。金额以人民币分记账，业务退款与支付渠道原路退款分开处理。

旧系统仍有未替换的业务，包括独立商户收款与分润、其他渠道原路退款、上游自动切换和域名证书自动开通。切换前还需核对业务覆盖、真实渠道联调、备份恢复及未结订单处置。当前没有生产切换或历史资金导入脚本。
