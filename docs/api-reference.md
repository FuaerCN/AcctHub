# PostgreSQL 商城接口参考

[文档目录](README.md) · [项目首页](../README.md)

路由入口为 [apps/api/app.ts](../apps/api/app.ts)。下表路径按实际 URL 编写。冒号开头的片段需要替换，花括号中的动作择一，例如 `/api/orders/:id/{claim,refund}`。旧版参数、请求头和路径不兼容，业务替代关系见[功能对照](features.md)。

## 请求约定

- 业务写入使用 JSON，金额字段 `price`、`cost`、`cents`、`expectedCents` 均为人民币分的十进制字符串。`bps` 为基点整数。业务 ID、SKU 和请求号通常为 UUID。按接口提交字段，禁止在客户端指定当前操作者与租户。
- 站内会话用 `Authorization: Bearer <token>`，令牌为 64 位小写十六进制字符串，有效期 12 小时。代理分销密钥另有前缀。支付通知按渠道原始格式处理。
- 常见错误体为 `{"code":"INVALID"}`。400 检查字段，401 重新验证身份，403 检查权限，404 检查归属或配置，409 读取具体业务码，429 放缓请求。503 `UNAVAILABLE` 时按 `Retry-After` 等待，写操作先查原单，重试时复用原业务请求号。`STALE` 需刷新版本，`PRICE_CHANGED` 需重新确认价格，`REQUEST_CHANGED` 表示原请求与当前意图不符。遇到超时或 `UNKNOWN` 先核对原单。
- `requestId` 由调用方在首次发送前生成并保存。重试保持原请求体，不为同一次消费另发新号。不同业务各有重放规则，不能假设所有 POST 都可直接重试。

## 公开入口与身份

| 方法与路径                                                                                               | 用途                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/readyz`                                                                                            | API 进程就绪状态，200 或 503，响应 `{ready}`                                                                                                                                                                                                               |
| GET `/api/site`、`/api/shops/:slug`、`/api/shops/:slug/articles`                                         | 当前域名绑定、公开店铺与商品、文章。域名已绑定时限制店铺                                                                                                                                                                                                   |
| GET `/api/fx`                                                                                            | 参考汇率状态 `off`、`unavailable` 或 `ready`。可用时附 `quote` 与 `remainingMs`                                                                                                                                                                            |
| POST `/api/auth/register`、`/api/auth/login`                                                             | `slug,email,password`。注册可带 `invite`，登录可带 `code`。若收到 `factorRequired: true`，补充验证器或恢复码后重试。成功返回 `token` 等身份信息                                                                                                            |
| GET `/api/auth/mail`，POST `/api/auth/guest`                                                             | 邮件开关。游客先提交 `slug,email` 获取邮件，再带 `code` 验证。可选 `lang`                                                                                                                                                                                  |
| POST `/api/guest/mailbox`                                                                                | 需启用邮件。提交 `slug,email,lang` 发一次性查单码，再带 `code` 取回 `access,seconds,items,more`。续页带 `access,before`（上页最后一个 buyer），退出带 `access,close:true`。查单授权仅通过 Bearer `access.buyer` 用于对应游客单，详见[游客购买](guest.md)。 |
| POST `/api/auth/mail/{request,reset}`                                                                    | 前者请求找回码，后者加 `reset,password` 和必要的 `code`                                                                                                                                                                                                    |
| GET `/api/oidc/status`、`/api/oidc/callback`，POST `/api/oidc/{start,complete}`，DELETE `/api/oidc/link` | [OIDC 登录与绑定](../packages/oidc/README.md)。写操作检查 Origin，绑定和解绑需要本站会话                                                                                                                                                                   |
| GET `/api/auth/me`、`/api/auth/security`，DELETE `/api/auth/sessions/:id`                                | 以下需会话。查询身份、安全状态与撤销会话                                                                                                                                                                                                                   |
| POST `/api/auth/{logout,password}`、`/api/auth/mfa/{start,confirm,disable}`                              | 注销、修改密码、启用或停用验证器。改密传 `currentPassword,newPassword` 和必要的 `code`                                                                                                                                                                     |

## 收银台与售后

- `GET /api/checkout/cart-plan?skus=...` 按逗号分隔的 1 至 50 个不同 SKU 查询本店会员支付分组。返回分组商品与分价、收款主体、拆单原因及各支付协议的限制。对照店铺已启用渠道展示，未列出的商品不可合并。预检不预留库存，不返回渠道商户资料。
- `POST /api/orders/cart` 用 `id,items` 发起钱包合并购买。`POST /api/checkout/cart` 用 `items` 和可选的 `collector` 预留外部合并支付。每组 2 至 10 个不同规格，逐件传 `requestId,sku,expectedCents,instant`。外部支付按服务端返回的主请求号和整组金额执行，取消释放整组。
- `POST /api/checkout/preflight` 提交 `sku` 和可选的 `coupon`。返回基础报价、余额、可售数、期限、表单要求、能否预留及是否预计审核。试算不生成订单。
- `GET /api/checkout/results?page=0` 每页 10 笔预留，传 `id` 精确查询购买请求号。`GET /api/refunds?checkout=<购买请求号>` 定位本人的关联退款。
- `GET /api/orders/:id` 用订单号读取本人的商城订单、交付快照、最近售后动作和补偿。
- `GET /api/manage/desk/analysis` 的统计口径见[经营工作台](desk.md)。`GET /api/manage/supply/trace` 的批次查询见[库存与供应](supply.md)。
- `POST /api/checkout` 使用下面的购买命令预留商品，`GET /api/checkout` 恢复并返回剩余秒数 `secondsLeft`，无有效预留时返回 `null`，`POST /api/checkout/:id/cancel` 取消。此处 id 为购买请求号。
- `POST /api/checkout/:id/payments` 提交 `provider,cents` 取得渠道请求号，金额为现金应付全额或钱包缺口。易支付还需 `method` 指定 alipay 或 wxpay，USDT 指定 TRC20、ERC20 或 BEP20。继续用返回的请求号与金额调用对应渠道接口，保留原支付方式。
- `GET /api/refunds` 读取退款队列。买家明确同意改退钱包时调用 `POST /api/refunds/:id/wallet`，id 为队列中的 payment。管理员按 receipt 发起渠道原退。
- `POST /api/support` 新会话可选 `category`，支持 missing、invalid、description、exchange、refund、other。管理员关闭时可传 `decision` 为 refund 或 credit，后者同时传入分字符串 `creditCents`。两种资金操作都需要 1 至 500 字理由。
- `GET /api/staff` 查询岗位邀请，`POST /api/staff` 提交 invite、accept 或 revoke 操作，字段见[岗位契约](../packages/contracts/staff.ts)。另见[开发者接口](developer.md)、[供应](supply.md)、[表单](forms.md)、[工作台](desk.md)、[通知](notifications.md)与[资产](assets.md)。

## 钱包与购买

1. 用 `GET /api/store` 获取 `balance,offers,orders,checkout,due`，按登录后的实际报价选择 SKU。用券时先 `POST /api/quote` 提交 `sku,coupon` 读取 `price`，试算不占名额。
2. `POST /api/orders` 提交下面的请求，示例金额为 12.50 元。实际请求使用店铺返回的 SKU 和价格。无券时省略 `coupon`。

```json
{
  "sku": "65f9731d-bb60-41f5-b44e-b707958529f3",
  "requestId": "e30176cc-f44c-4cfa-b315-846016ef73ab",
  "expectedCents": "1250"
}
```

3. 返回订单对象，含 `id,sku,title,kind,price,state`。配置即时交付的商品需同时提交 `instant: true`，通过审核规则时直接进入 `claimed`，其余普通新单为 `reserved`。对同一订单 `POST /api/orders/:id/{claim,refund}` 选择领取或退款。领取后卡密商品用 `GET /api/orders/:id/card` 读取 `{code}`，禁止记录响应正文。`GET /api/orders?q=关键词&page=1` 查询本人订单，每页 20 条。

| 方法与路径                                                                                   | 请求或约束                                                                                                                                                                                               |
| -------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| POST `/api/redeem`                                                                           | `code` 兑换余额                                                                                                                                                                                          |
| GET、POST `/api/topups`、`/api/alipay`、`/api/epay`                                          | GET 读取 `enabled,items`。POST 提交 `requestId,cents`，Stripe 至少 500 分。易支付另传 `channel`，取 `alipay` 或 `wxpay`                                                                                  |
| POST `/api/topups/:id/check`、`/api/alipay/:id/check`、`/api/epay/:id/check`                 | 使用充值 ID 主动复核。浏览器回跳不代表入账                                                                                                                                                               |
| GET `/api/usdt`，POST `/api/usdt/{quote,proof,review,recheck,refund}`                        | 非管理员报价传 `requestId,network,whole`，关联收银台时用 `cents` 替代 `whole`。提交凭证传 `id,hash`。管理员复核传 `id,action`，`confirm` 另带 `amount,confirmations,eventIndex,at`，`reject` 带 `reason` |
| GET、POST `/api/groups`，POST `/api/groups/:id/join`                                         | 管理员以 `sku,price,goal,deadline` 设团。非管理员以 `expectedCents` 和按需填写的 `form` 参团，按团和买家识别重复加入                                                                                     |
| GET、POST `/api/bundles`，POST `/api/bundles/:sku/buy`，GET `/api/bundles/receipts/:request` | 管理员以 `title,price,skus` 建套餐。列表返回 `parts`，含 `sku,title,form`。购买传 `requestId,expectedCents`，按子商品 SKU 提交 `forms`，回执按请求号查询                                                 |
| GET、POST `/api/pricing`，POST `/api/pricing/{unlock,checkout}`                              | 管理员配置 `ordinary,secret,pick,flash,bulk` 规则。解锁传 `pass`。结账传 `rule,requestId,quantity,expectedCents`，按规则带 `pass` 或 `selection`，表单答案传 `form`                                      |
| GET、POST `/api/support`                                                                     | 查询从 `page=0` 开始。传 `orderId` 时限第一页，返回对应的可见会话。写入 `orderId,revision,action,body`，动作 `message,close,replace`，换卡仅工作人员可操作                                               |
| GET、POST `/api/restock-alerts`，GET `/api/seats`，POST `/api/seats/language`                | 到货订阅、席位期限与提醒语言。设置传 `lang` 和可选的 `hours`（0、24、72、168）                                                                                                                           |

支付平台通知入口为 `POST /api/webhooks/stripe/:merchant`、`POST /api/webhooks/alipay/:merchant`、`GET /api/webhooks/epay/:merchant`。易支付浏览器回跳为 `GET /api/webhooks/epay/:merchant/return`。这些路径不使用买家令牌。

## 代理、分店和分销

- GET `/api/referrals` 查邀请信息，管理员 POST 同路径设置 `bps`。管理员 `POST /api/agents` 以 `email` 授予代理。代理或管理员 `GET /api/branches`，代理 POST 同路径传 `slug,password,confirmed:true` 开店。
- 代理 `GET /api/agent/key` 读当前密钥状态，POST 同路径签发新密钥，`DELETE /api/agent/key/:id` 撤销。只在签发响应中获取明文。
- 分销调用使用 `Authorization: Bearer ah_<64位小写十六进制>`。`GET /api/reseller/v1/products` 返回 `products` 数组，包含 `sku,title,kind,price,available,warrantyDays,form`。按该价格向 `POST /api/reseller/v1/orders` 提交 `sku,requestId,expectedCents`，按需附[表单](forms.md) `form`。成功返回 `requestId,order,delivery`，卡密商品的交付字段为敏感内容。`GET /api/reseller/v1/orders/:requestId` 查询原单，已撤销订单交付字段为空。
- 管理员 `POST /api/upstream/budget` 写入 `cents,version` 设置日额度，`GET /api/upstream`、`GET /api/upstream/products/:source` 查看采购与源目录，`POST /api/upstream` 指定货源，`POST /api/upstream/route` 按规则择源，`POST /api/upstream/:requestId/recover` 只核对原单。参数见[采购接口](../packages/upstream/README.md)。

## 店铺管理

以下接口仅限管理员。

| 方法与路径                                                                                     | 用途                                                                                                                                      |
| ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/api/manage`，POST `/api/offers`，PATCH `/api/offers/:sku`，POST `/api/offers/:sku/cards` | 商品、价格与库存。新建传 `title,price,cost,available`，可带 `published,codes`。卡密数量须与库存一致，每批 1 至 500 条。修改需带 `version` |
| GET、PATCH `/api/manage/site`，GET、POST `/api/manage/articles`、`/api/manage/seats`           | 站点、商品展示、文章、服务期限                                                                                                            |
| GET `/api/manage/locales/:sku`，POST `/api/manage/locales/{draft,review}`                      | 商品译文、草稿与审核                                                                                                                      |
| GET、POST `/api/coupons`，POST `/api/vouchers`                                                 | 优惠券传 `code,cents,days,limit`，充值码传 `cents`                                                                                        |
| GET `/api/manage/orders`、`/api/manage/orders/:id`，POST `/api/manage/orders/:id/refund`       | 搜索传 `q,state,page`，第一页为 1。符合条件的未领取订单退款传 `reason`                                                                    |
| GET、POST `/api/manage/trading`、`/api/manage/fulfillment`                                     | 交易开关写入 `version,paused,reason`，交付限额写入 `version,minutes,capacity,reviewCents`。容量和普通购买审核起点分别设零关闭             |
| GET `/api/manage/fulfillment/reviews?page=0`、POST `/api/manage/fulfillment/approve`           | 查看待审列表，按 `id` 放行非本人订单                                                                                                      |
| GET `/api/manage/hooks`，POST `/api/manage/hooks/retry`                                        | 分页从 0 起。重试传 `id,generation`                                                                                                       |

## 财务与审计

| 方法与路径                                                                     | 权限与用途                                                                                                                                                          |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| GET `/api/finance`、`/api/finance/wallet`                                      | 登录用户按身份查看财务与本人钱包流水，流水可带 `before`                                                                                                             |
| POST `/api/withdrawals`，POST `/api/withdrawals/:id/{approve,reject,pay,send}` | 代理提交 `requestId,cents`。管理员审批、拒绝或登记打款，人工打款传 `reference`。网关模式的 `send` 传 `confirm=true` 和整数分字符串 `cents`，见[提现网关](payout.md) |
| GET、POST `/api/finance/members`                                               | 以下限管理员。按 `email` 查会员。写入 `email,version,requestId,action,cents,reason`。`freeze,resume,revoke` 使用 `"0"`，`credit,debit` 使用正分值                   |
| POST `/api/finance/relations`、`/api/finance/rates`                            | 代理关系传 `email,parent,bps`，分销让利传 `email,bps,version`                                                                                                       |
| GET、POST `/api/finance/reversals`                                             | 例外撤销已领取订单，查询可带 `id`，提交传 `id,reason`                                                                                                               |
| GET `/api/returns`，POST `/api/returns/:id/{start,check}`                      | 按 provider 选择 stripe、alipay 或 epay 整笔原路退款。用充值 ID，发起需 `reason`。未知结果只核对                                                                    |
| GET `/api/finance/reports`、`/api/audit`                                       | 必填 `from,to`，UTC 日期，含起始不含截止，最长 366 天。审计可传 `id,group,before`，每页 100 条，下一页使用 `next` 作为 `before`                                     |

审计分类为 `all,member,config,branch,catalog,commission,payout,refund,stock,alert`。CSV 在界面生成。审计仅导出已加载记录，报表导出所选期间。

## 运营与扩展接口

- `GET /api/manage/{card,mfa,mail}-keys` 返回本店当前版本、待处理数与可切换版本。管理员提交 `POST /api/manage/{card,mfa,mail}-keys` 的 version、next。每次最多处理 50 行，版本相等时继续当前轮换。
- `POST /api/audit/export` 记录 area（audit 或 finance）及导出行数 count，前端得到确认后再生成文件。
- `GET /api/finance/statements` 返回最近 30 批核对结果。管理员可 POST 同一路径上传[标准日结单](integrations.md)。`POST /api/finance/statements/period` 使用 from、to 和 close 执行[期间核对或关账](closing.md)。
- `POST /api/finance/statements?preview=1` 限管理员。提交与日结相同的 JSON，只读返回本地笔数、渠道笔数、差异数与至多 20 条脱敏差异样本，按分列出双方金额。确认时使用不带预览参数的日结接口重新核对。
- `GET /api/tiers` 查询等级。管理员使用 `POST /api/tiers/config` 设定价格、直接奖励与让利。用户通过 `POST /api/tiers/upgrade` 明确确认单次升级。
- 普通购买可传 promoCents。试算与退款见[消费金规则](../packages/referrals/README.md)。选号规则 premiums 按库存编号映射到 label 和 extra（非负分字符串），最多 100 项。
- 分销余额与批量请求见[分销 API](../packages/reseller/README.md)。采购参考量见 `GET /api/upstream/availability`。
