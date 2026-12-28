# 部署与首次开店

[文档目录](README.md) · [项目首页](../README.md)

使用独立 PostgreSQL 16 集群。API、任务进程和迁移器来自同一镜像。独立账号、会话和交易契约，禁止读取 D1、双写或把旧余额直接当作新系统期初余额。

## 首次开店

首次部署可按[源码快速安装](../README.md#从源码自部署)生成本地配置。已有密钥管理工具时可分别注入 STORE_PASSWORD、STORE_RUNTIME_PASSWORD、STORE_CARD_KEYS、STORE_MFA_KEYS。启用邮件密钥环时另配 STORE_MAIL_KEYS。数据密钥环均为版本号到十六进制密钥的 JSON 对象，首次安装必须包含版本 1。[轮换说明](keys.md)介绍文件方式。每个版本、密码及验证器密钥分别使用不同的 32 字节随机数编码成 64 位十六进制。保管卡密与验证器密钥及数据库备份，重建容器时不要重新生成。另将首位管理员密码注入 ACCT_ADMIN_PASSWORD，长度 12 至 128 字符。不要将密钥写进仓库。

```powershell
docker compose -f compose.postgres.yaml up -d --build
docker compose -f compose.postgres.yaml exec -T -e ACCT_ADMIN_PASSWORD api node packages/identity/create-tenant.ts main admin@example.org
Remove-Item Env:ACCT_ADMIN_PASSWORD
```

把示例邮箱替换为管理员邮箱。访问 [主店](http://127.0.0.1:3100/?shop=main) 登录。管理页先建商品草稿、补库存再上架。用独立会员账号兑换测试码验收购买、未领取退款和领取后的售后。严禁在真实账套中发放测试余额。关闭服务用 `docker compose -f compose.postgres.yaml down`，保留数据库卷。

迁移器在单事务内持锁核对有序 SQL 和摘要，阻止迁移缺失、降级、改写。只有迁移器使用数据库管理账号。运行角色禁止直接修改账本余额投影。升级前先备份，在独立集群演练还原和对账。旧版数据卷不适用于此入口。

## 可选集成

对外服务需配置 HTTPS 反向代理，保留原始 Host 并限制允许的域名。SITE_HOSTS 为小写域名到店铺标识的 JSON 对象，例如 `{"shop.example.org":"main"}`。未映射的主站可选择店铺。可选用 [Caddy 证书自动管理](./postgres-edge.md)。支付渠道配置为按店铺独立的 JSON 数组，每项都必须包含 tenant（建店命令输出的租户 UUID）和 merchant（渠道内唯一的稳定商户标识）。不得把已用标识重新分配给其他商户。以下回调中的 :merchant 替换为对应的标识。

| 渠道配置         | 其余字段                                                            | 接收通知                            |
| ---------------- | ------------------------------------------------------------------- | ----------------------------------- |
| STRIPE_MERCHANTS | secretKey、webhookSecret、origin，merchant 使用 acct_ 开头的账户 ID | POST /api/webhooks/stripe/:merchant |
| ALIPAY_MERCHANTS | app、seller、privateKey、publicKey、store、active                   | POST /api/webhooks/alipay/:merchant |
| EPAY_MERCHANTS   | pid、origin、privateKey、publicKey、store、active                   | GET /api/webhooks/epay/:merchant    |

store 和 Stripe 的 origin 均为对应商店的 HTTPS 源，易支付 origin 为网关 HTTPS 源，均不带尾斜杠。迁移前若存在没有商户归属的历史渠道订单，不得猜测归属。独立商户配置不包含银行侧自动分账。

UPSTREAM_SOURCES 是上游数组，每项包含本地 tenant UUID、来源 id、HTTPS origin 和上游分销 key。通过 [优先采购规则](../packages/upstream/README.md) 可在下单前自动择源。响应丢失时先核对原采购，不要直接切换供应商重复下单。

邮件功能需设置 RESEND_API_KEY（或配置[独立邮件网关](integrations.md)）、MAIL_FROM 和独立的 STORE_MAIL_KEYS 密钥环。注册通知、找回码与改密通知由任务进程投递。启用两步验证的账号找回时仍需验证器或恢复码。邀请链接在个人中心生成，会员邀请仅统计来源。管理员可按基点设置代理邀请的毛利分成，为零时不创建新分佣关系。

USDT_NETWORKS 默认空数组。固定或动态报价、人工复核、三链自动核单和托管原路退款见 [USDT 接入](../packages/usdt/README.md)。

GET /readyz 检查数据库连接、运行角色和关键账本权限，返回 503 时不应接入流量。该检查不覆盖外部渠道与后台任务的可用性。

管理页可按店铺暂停新订单、上游采购、提现申请与审批。暂停与恢复均须记录原因，同一版本仅允许一次变更。已提交的订单可以重试或退款，已批准且实际完成的打款仍须记账。此开关不撤回已向上游发出的请求，不阻断充值回调。

启用邮件后，游客使用一次性邮箱码进入同一店铺购买，无需预设密码。验证成功后才创建会员记录，同一邮箱可查回原有订单。游客在个人页再次验证邮箱设置密码后，改用常规登录。第三方登录需先绑定，配置见 [OIDC 部署](../packages/oidc/README.md)。

五语文案可手动录入。LOCALE_AI 可按店铺标识设置 url、key、model。管理员主动生成草稿时向指定 HTTPS 网关提交 model、task（translate 或 polish）、locale 及 source 中的 title、category、description，使用 Bearer 鉴权。网关返回同结构的三个文案字段，人工审核发布。源文案更改会撤回旧译文。

Stripe、支付宝和易支付已到账充值支持整笔原路退款。订单关联来款先从售后按来源审核，独立充值从渠道记录处理。管理员填写原因，系统先冻结等额钱包余额，余额不足时不发送退款请求。未知结果只查单，超过 24 小时由巡检提示。核对失败终态后解冻，未查到渠道记录的款项仍需人工核实。报表分列充值总额和原路退款。

管理员在财务页展开会员可停用或恢复账号、撤销会话和分销密钥、按原因增加或扣减余额。调整事件独立过账并参与对账，不计为销售。停用后旧会话不再恢复。

代理可以用独立密码开设一家子店，最多 32 层。主站 STORE_ORIGIN 必须是未绑定单店的 HTTPS 源才能从绑定域名跨店登录。分店自行管理库存、顾客、商户配置和账套。上级可在财务页按代理设置分销接口的毛利让利比例，零售价减去向下取整的让利金额，最低一分。成本超过售价的商品不进入分销目录。普通零售价格不受此配置影响。

公告和帮助文章支持草稿、发布和撤下。开启邮件后，已登录顾客可以登记缺货通知。到货任务会在库存恢复时将通知写入邮件队列。

## 验收

使用项目固定的 Node、pnpm 和 Docker，安装锁定依赖和 Playwright Chromium 后运行 `pnpm run test:pg`。脚本启动临时数据库，连续执行两轮迁移，运行 PostgreSQL 集成测试，再以受限账号运行浏览器流程，最后移除临时容器。支付、上游与通知测试使用模拟外部服务。另执行 `pnpm run check` 检查仓库级约束。

## 替换边界

新版已覆盖多租户注册、两步验证、站点展示、商品及库存、阶梯价与限时价、口令与选号、组合与拼团、优惠券、充值和兑换、订单、领取、退款、质保、代理佣金与提现、分销接口、上游采购、财务报表与对账。金额以人民币分记账，业务退款与支付渠道原路退款分开处理。

管理页支持预检并批量上下架、按订单检索退款、设置首次领取的滚动限额。发货上限为零时不限量。普通零售审核起点为零时关闭审核，启用后达到起点的订单由其他管理员审核，等待期间允许退款。拼团与即时交付不进入大额人工审核。采购日额度默认为零，按 UTC 日期计算，开启采购前先配置额度。已领取重查与退款不占额度。服务期限按首次领取时间固定，期限届满后停止展示卡密。运营需在外部平台手工移除到期席位。

会员优惠按毛利让利，游客不适用。[收银台](checkout.md)预留在服务端保存 15 分钟。关联支付完成后尝试成交，独立充值或兑换后仍需手动确认。可选 FX_SOURCE_URL 和 FX_MAX_AGE_SECONDS 仅影响外币参考价。任务进程的 STORE_HOOKS 见[履约通知](../packages/hooks/README.md)。

分店独立收款与核算，不进行跨商户渠道自动分账。渠道原路退款均由管理员申请，任务复核终态。切换前须独立处理存量订单和资金、验证真实渠道、演练备份恢复。代码替换不会迁移生产数据或变更流量。
