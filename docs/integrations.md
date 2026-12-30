# 密钥、渠道和日结核对

[文档目录](README.md) · [项目首页](../README.md)

## 卡密在线轮换

在 API 进程注入 STORE_CARD_KEYS，内容形如 `{"1":"<原密钥>","2":"<新密钥>"}`。每个值使用独立随机生成的 64 位十六进制字符串，示例占位符不能用于部署。已有 PostgreSQL 库升级时，版本 1 必须沿用原 STORE_CARD_KEY 的值，单密钥变量已移除。首次启动核对数据库所需版本与密钥标记，历史无标记的版本先抽取库存验证解密和指纹。失败时停止启动，核查挂载、备份与版本，切勿重新生成同版本密钥。

如需热更新，可在 Compose 叠加文件中只读挂载密钥目录，并将 STORE_CARD_KEYS_FILE 设为容器内绝对路径。文件内容与环境变量格式相同，同一密钥环只能配置文件或环境变量其中一种。文件不可用时操作失败。使用密钥管理系统分发文件，在目录内原子替换，避免覆盖写入期间读到部分内容。

1. 将包含新旧版本的密钥环分发到全部 API 实例，确认每个实例都能读取。环境变量模式需要滚动重建实例。版本号全局对应唯一密钥，禁止复用。
2. 逐店打开管理页的卡密密钥轮换，选择更大的版本。首次提交同时切换新写入版本。库存使用 AES-256-GCM 绑定店铺和商品，轮换时重新计算店内去重指纹。
3. 每次 POST `/api/manage/card-keys` 携带当前 version 与目标 next，处理最多 50 行，跳过占用中的行。切换到版本 2 后，后续批次两个字段都填 2。界面连续处理，关闭页面或暂时无进度时可重新查看剩余量并继续。剩余量归零后才能再升版。
4. 在所有店铺完成后核对以下查询。只要查询仍返回某个版本，就要保留对应密钥。库存包括隔离记录。没有库存和轮换记录的新店使用当前密钥环中最小的版本。

```sql
SELECT DISTINCT key_version FROM stock_cards
UNION SELECT max(version) FROM card_rotations GROUP BY tenant;
```

5. 备份并试恢复数据库及配套密钥环，确认历史备份仍能取得其对应密钥，再从在线配置移除旧版本。轮换记录保留操作人和版本。登录验证器和在途邮件可分别在线轮换，见[三个密钥环的运维流程](keys.md)。

## 收款、采购和原路退款

[订单退款](checkout.md)按原支付构成退回钱包和消费金，渠道实付部分先计入待退款。独立充值原退要求钱包有足额可冻结余额。结果未知时凭原申请号查单，禁止重新发起或手工释放。保留原商户配置直到在途单结清。支付宝按退款申请号、易支付按渠道退款号核对，Stripe 按退款对象核对。详见[异常处理](operations.md)。

- [链上核单与托管退款](../packages/usdt/README.md)说明节点、报价、确认数和托管契约。上线前验证付款来源可接收退款，特别注意交易所归集地址。
- [上游协议](../packages/upstream/README.md)与[分销接口](../packages/reseller/README.md)说明价格上限、采购恢复和批量重试。未决采购不得换源重买。

## 日结单

财务页上传完整 JSON，或仅为 jobs 配置 STATEMENT_FEEDS 数组，每项包含 tenant、channel、url、token。任务每小时向 HTTPS 地址发起 GET，带 Bearer 令牌及 day、channel 参数，拉取上一个 UTC 自然日。仅当最近一批也是自动核对，且本地和渠道两侧流水均未变化时，12 小时内跳过重复记录。失败时检查任务日志，跨日缺口需人工补传。

```json
{
  "tenant": "8b285189-4c97-4e4a-ab29-74c021e700a2",
  "channel": "stripe",
  "day": "2026-01-01",
  "complete": true,
  "rows": [{ "merchant": "acct_example", "kind": "payment", "receipt": "pi_example", "cents": "1290" }]
}
```

每份文件包含本店该渠道所有商户当日成功入账及退款，最多 10000 行、4000000 字节。按本地支付入账、链上复核通过或退款终结的 UTC 日期归属，银行清算日期可能不同。金额为未扣手续费的正人民币分字符串，退款用 refund，收款用 payment。商户、方向和流水号组合不得重复。禁止分片冒充整日。

| channel | merchant     | 收款流水                     | 退款流水                         |
| ------- | ------------ | ---------------------------- | -------------------------------- |
| stripe  | 商户账号     | payment_id                   | refund_id                        |
| alipay  | 配置商户标识 | trade_no                     | 退款申请号                       |
| epay    | 配置商户标识 | trade_no                     | refund_no                        |
| usdt    | 网络名       | 交易哈希与事件序号用冒号拼接 | 退款交易哈希与事件序号用冒号拼接 |

链上哈希使用小写且无 0x 前缀。最近 30 次结果展示笔数与差异数，每批保留至多 20 个差异样本，标识取 `SHA256(JSON.stringify([merchant,kind,receipt]))` 十六进制前 16 位。local 表示仅本地有，external 表示仅渠道有，amount 表示金额不同。按原渠道流水复核。fee 表示手续费与已登记值不同。差异行按本地和渠道顺序列出整数分，缺失一侧标记为横线。预览不写账。正式核对仅在所有流水与既有手续费均匹配后登记新费用，不自动改写原始凭证。完整性声明仍需由上游保证。

### Stripe 原始明细

1. 从 [Stripe 余额报告](https://docs.stripe.com/reports/balance) 下载单商户单个 UTC 自然日的 Balance change from activity 明细 CSV。选择英文列名，包含 `created_utc`、`reporting_category`、`payment_intent_id`、`source_id`、`currency`、`gross`、`fee` 和 `net`。仅接收 UTF-8、人民币结算、仅含成功收款与退款的非空明细。原始时间需为 UTC，格式如 `2025-01-01 08:30:00`。
2. 核对商户账号并填入 `acct_` 开头的签约标识。选择文件，先预览本地与渠道的单边缺失、金额和手续费差异。浏览器本地读取 CSV 并只上传必要的日结字段，商品备注等额外列不上传。商户需自行核实导出数据完整且属于该账号。
3. 收款使用 `payment_intent_id`，退款使用 `source_id` 的退款编号。金额按元精确换算为分，收款为正数，退款为负数，费用为非负数，净额等于毛额减费用。遇到重复、跨日、非人民币、争议、其他类别或净额不平，拒绝整份导入。多商户、空单及不满足上述条件的渠道使用经过核实的完整日结 JSON，不能删除异常行后将剩余数据当成整日账单。
4. 使用受控 HTTPS 数据源自动拉取时，在 `STATEMENT_FEEDS` 的 Stripe 项中添加 `stripeActivityMerchant` 并填写签约标识。数据源须按请求日期返回完整原始 CSV。该选项复用现有每小时任务和只允许昨日 UTC 数据的校验，并非直接调用 Stripe 商户接口。手动与自动提交同样通过日结核对，差异需先由商家核实。

## 登录、邮件和审计

按[登录配置](../packages/oidc/README.md)为每个域名设置 OIDC_PROVIDERS，配合 SITE_HOSTS 绑定店铺。邮件使用 MAIL_FROM 和独立 STORE_MAIL_KEYS。使用 Resend 时设置 RESEND_API_KEY，或设置 MAIL_GATEWAY_URL 和 MAIL_GATEWAY_TOKEN 切换至 HTTPS 网关。网关接收 Bearer 认证的 JSON POST，字段为 from、to 数组、subject、text，须按 Idempotency-Key 去重，成功返回含非空字符串 id 的 JSON 对象。

MAIL_BRANDS 为按店铺 slug 索引的对象，可覆盖 sender、subject、footer。STORE_ALERT_LANG 默认 zh-CN。任务每 30 秒检查交易开关、财务及日结异常，向管理员排队发送提醒。凭据在授权页面领取。管理端业务读取与导出申请留痕，导出记录只能证明请求发生。
