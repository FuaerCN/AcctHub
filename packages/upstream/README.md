# 自建分销站采购

服务端设置 `UPSTREAM_SOURCES`，其值为 JSON 数组，每一项包含以下配置。

- `tenant` 为本地租户 UUID。
- `id` 为当前租户内唯一的采购源标识，仅限小写字母、数字、下划线和短横线。
- `origin` 为经过运维确认的 HTTPS 站点源，禁止路径、尾斜杠、重定向、用户名及口令。
- `key` 为该站点代理分销密钥，仅允许配置在服务端。对接期间切勿将同一来源标识转给其他代理账户。

采购前配置本地 `STORE_CARD_KEYS`，确保可加密保存到货卡密。管理员选择已配置的采购源、上游商品和本地同成本卡密商品，确认后按单张购买。采购通过上游代理余额支付，凭证借记库存，贷记上游钱包。密钥与明文交付内容不会写入采购记录。演示或测试请勿使用真实密钥和生产来源。

## 管理接口

所有接口仅允许管理员通过站内会话访问。

店铺首次使用时每日额度为 0，需在采购页设置额度才能购买。额度按 UTC 自然日计算，预占随本地采购意图在外部下单前提交。可用额度为每日额度扣除当日入库金额和所有待确认及待核查金额，最低为 0。未确认订单跨日保持占用，明确拒绝即释放，成功入库后计入确认日。调低额度不会撤销既有采购或阻止原单核对。

- `POST /api/upstream/budget` 提交每日人民币分字符串 `cents` 和当前配置版本 `version`。初始版本为 0，每次调整会记录操作者和新版本。
- `GET /api/upstream` 的 `budget` 返回 UTC 日期 `day`、版本 `version`、日额度 `cents`、当日入库 `spent`、待确认占用 `held` 及可用额度 `remaining`。超额下单返回 HTTP 429。

- `GET /api/upstream` 返回本租户源名称、本地卡密商品及最近采购，优先显示待确认和需复核记录。
- `GET /api/upstream/products/:source` 读取该源上游分销协议商品目录，仅列出卡密商品。
- `POST /api/upstream` 提交 `requestId`、`source`、`remoteSku`、`sku`、`cents`。请求号及两端商品标识使用 UUID，采购单价为整数分字符串。调用方须为同一次购买持久保留原请求号。
- `POST /api/upstream/:requestId/recover` 只使用原上游请求号查询，不会发起新购买。

本地采购意图先于外部请求落库。结果为 `imported` 表示到货并记账，`rejected` 表示首次请求获明确拒绝，`unknown` 表示未确认，`review` 表示收到异常凭据、成本已变动或卡密重复等需核对情况。网络中断、上游 404 或服务重启期间应先查原单；即使意图落库后尚未发送即中断，也不能仅凭 404 推定外部未扣费。无终态时由管理员联系供应方核实，不自动换号重购。

本地回归使用模拟 HTTP 响应及独立 PostgreSQL 数据库，不向外部站点付款。

## 优先采购

UPSTREAM_ROUTES 为数组。每个规则由 tenant、sku 和 choices 组成。同一租户的本地商品只能有一条规则，choices 按优先级列出 1 到 4 个包含 source 和 remoteSku 的对象。需由管理员事先核对商品等价性。

管理员确认后，POST /api/upstream/route 接收 requestId、sku 和 cents。只在发单前查询候选目录，选择同成本、有库存的卡密。首次选定的来源和远程请求号随采购意图落库。并发重试只能查询该来源，即使其他供应商恢复库存也不会重新发单。同一商品有未核对订单时禁止再次采购。

## 多协议与库存参考

`GET /api/upstream/availability` 按需读取供应商余额与目录。每个本地商品分别估算可采购量。先去除相同来源的重复 SKU，再按供应商可用余额折算同成本商品数量，合并后按店铺当日剩余额度封顶。有未核实采购的本地 SKU 可采购量按零返回。来源不可访问或余额未知时该来源不计入估算。不同商品会共用余额与日额度，禁止汇总各行估值或将估值计入在售库存。

来源通过 `protocol` 选择协议，未指定时使用 `accthub`。每个上游账户只配置一次。选源始终使用预先配置的 HTTPS 地址，单次响应限制 2 MiB，禁止重定向。更换协议、来源地址或 JSON 字段映射前，先处理未决采购。不得更改既有来源编号所代表的账户。

### JSON 映射

仅支持经确认的人民币卡密接口。供应商必须按请求号幂等扣款、以人民币分字符串接收并强制核对成交单价、支持原号查单。来源配置范例如下，实际密钥只配置在部署端。

```json
{
  "tenant": "76ab96b2-61ac-445c-a3ae-39d4fa7f524b",
  "id": "partner",
  "protocol": "json",
  "origin": "https://supplier.invalid",
  "key": "<由部署端提供>",
  "mapping": {
    "paths": { "products": "/goods", "balance": "/funds", "order": "/purchase", "lookup": "/query" },
    "request": { "id": "reference", "sku": "product", "price": "limit" },
    "products": {
      "rows": "data.list",
      "sku": "product",
      "title": "name",
      "price": "amount",
      "available": "count"
    },
    "balance": "data.cash",
    "receipt": {
      "requestId": "data.reference",
      "sku": "data.product",
      "price": "data.amount",
      "id": "data.id",
      "state": "data.status",
      "paid": "OK",
      "delivery": "data.content"
    }
  }
}
```

服务端以 Bearer 请求头认证。商品和余额使用 GET，下单使用 POST JSON，仅发送请求号、商品标识和预期分价。查单使用 GET，在 lookup 后追加斜线和原请求号。点分路径只读取 JSON 自有字段，商品字段相对每个数组元素读取。库存为非负整数，商品及订单标识须为 1 至 80 位英文、数字、短横线或下划线。仅将状态等于 paid 配置值且请求号、商品、金额都吻合的单笔交付入库。无确切结果的响应保留采购意图，不自动重试扣款。

### 云枢商城

依据[云枢官方开发者文档](https://yunshutoken.com/api-access/)，仅对接商城接口。配置 `protocol` 为 `yunshu`，`origin` 固定为 `https://yunshutoken.com`，使用商城专用密钥和 `skus` 字符串数组。仅允许经人工核对的单一规格、单件自动交付卡密，最多配置六个商品编码。目录使用商品列表的参考价格，发单前复核实时库存及人民币报价。

报价不锁价。默认仅读取目录与余额。启用采购前须在供应方实际设置单笔硬上限，并用 `ceilingCents` 配置同一金额的整数分值（100 至 5000000）。本地只能校验配置值，无法确认供应商控制台设置。仅当采购金额与该上限及实时报价均一致时发单。按原请求号查询状态，支付金额不符时转人工核查。上游成功回执不回显商品编码，依赖官方原号查单的订单绑定保证。当前验证仅用模拟响应，没有实际调用、付款或核验商户设置。
