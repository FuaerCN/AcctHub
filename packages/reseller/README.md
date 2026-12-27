# 代理分销 API

代理在控制台签发服务端密钥，每个代理同时只允许一把生效密钥。明文只在签发时返回一次。请保存在服务端密钥管理器中。接口使用 HTTPS，请求头携带 `Authorization: Bearer <分销密钥>`。撤销后重新签发仍可查回本代理原分销订单。普通商城会话不能代替密钥。

## GET /api/reseller/v1/products

返回 `products` 数组。每项包含 `sku`、`title`、`kind`、`price`、`available`、`warrantyDays` 和 `form`。价格是人民币整数分字符串。库存为查询时快照，下单事务会再次核对。

## POST /api/reseller/v1/orders

请求类型为 `application/json`。单笔购买一份，直接使用钱包余额支付并领取，不使用优惠券。

```json
{
  "requestId": "4a82166c-4d88-4e91-8b77-2cec53eb1f7a",
  "sku": "76ab96b2-61ac-445c-a3ae-39d4fa7f524b",
  "expectedCents": "1299"
}
```

请求号须由调用方在首次发送之前持久保存。每位买家跨渠道共用请求号空间。网络超时或结果未知时使用相同请求号与原参数再次提交，禁止换号补单。仅已提交的成功交易绑定请求号。返回 `requestId`、`order` 和 `delivery`。订单含 id、sku、kind、title、price 和 state。卡密商品的交付值是卡密，数字授权的交付值是订单编号。交付值不得记入普通日志。

## GET /api/reseller/v1/orders/:requestId

按客户端请求号查询本代理的分销订单。返回与成功下单相同的结构。仅已领取且未冲正的订单可获得交付值。冲正后的订单状态为 `revoked`，交付值为 `null`。并发下单尚未提交时查单可能暂时返回 404，应使用原请求号重试。

错误响应包含 `code`。400 表示请求格式无效，401 表示凭据无效或已撤销，404 表示没有可见的分销订单，409 表示余额不足、库存不足、价格变更或请求号冲突等业务冲突。已确认的价格变化须重新取得购买授权。

## 余额与批量接口

- `GET /api/reseller/v1/balance` 返回当前代理的人民币钱包，`currency` 为 `CNY`，`cents` 为整数分字符串。
- `POST /api/reseller/v1/batches` 接收批次请求号及明细。每个 `expectedCents` 是单价，批次总数量限制为 1–20。整批扣款、交付和佣金确认在同一事务完成，缺货、余额不足、价格变更等任一失败均整批回滚。
- `GET /api/reseller/v1/batches/:requestId` 按批次请求号读取结果。结果的 `items` 按明细顺序展开每份交付，格式与单笔结果一致。已冲正的子订单不再返回交付内容。

```json
{
  "requestId": "b49f360a-a7a9-4a69-afa8-62e304a3610e",
  "items": [{ "sku": "76ab96b2-61ac-445c-a3ae-39d4fa7f524b", "quantity": 2, "expectedCents": "1299" }]
}
```

如果商品 `form` 非空，单笔请求或对应批量明细须附 `form`，含 `revision` 和按定义排列的 `values`，详见[购买表单](../../docs/forms.md)。同一行购买多件共用一份答案，不同收件信息请分别下单。答案不写入重试日志。

批次号须提前保存并独立生成。响应丢失时先查原批次，或使用同一请求号和完全相同的明细重试。变更明细顺序、数量或价格均视为不同请求，不得复用已成功的批次号。
