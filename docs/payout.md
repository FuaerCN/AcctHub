# 提现网关

[文档目录](README.md) · [项目首页](../README.md)

默认 `PAYOUT_GATEWAYS=[]`，沿用人工打款。API 和 jobs 必须使用一致的服务端配置。以下为项目自定义 HTTPS 适配契约，仅适用于受控商户网关，需由对接方实现和验证。

```json
[
  {
    "tenant": "11111111-1111-4111-8111-111111111111",
    "merchant": "store_01",
    "url": "https://payments.example.invalid/v1",
    "token": "replace-with-private-token",
    "beneficiaries": [
      {
        "buyer": "22222222-2222-4222-8222-222222222222",
        "recipient": "verified_01"
      }
    ]
  }
]
```

每店一个商户，基址不带尾斜线、查询或凭据，令牌为 16 至 2048 个可见 ASCII 字符。仅配置已由外部服务实名核验的收款人代号，禁止在映射中填写银行卡号或姓名。商户、代号和流水号限 1 至 96 位字母、数字、下划线、短横线。启用店铺无映射时审批失败。审批时固定收款人、商户和网关，历史人工审批单仍走人工流程。切换前先清理在途事项。

## 审批与查单

1. 代理申请后，金额由钱包转入待付款。审批通过只绑定路由，未发送前可以拒绝并退回余额。
2. 管理员核对账号及金额，单独确认 `POST /api/withdrawals/:id/send`，请求体为 `{"confirm":true,"cents":"500"}`。系统校验权限、金额、暂停状态、代理欠款及绑定，先把状态提交为 `unknown`，再向网关发一次请求。此后不能人工登记或取消。接口成功只表示已受理，需查看最终状态。
3. 所有网关请求使用 `Authorization: Bearer <token>`，超时 8 秒，不接受重定向。`POST /payouts` 以提现 UUID 为 `Idempotency-Key`。请求体含 `tenant,merchant,id,recipient,cents,currency`，全为字符串，分别为租户 UUID、商户、提现 UUID、收款人代号、人民币整数分及 `CNY`。网关必须持久按商户和提现号防重，重复请求不能二次付款。
4. 只采信 `GET /payouts/:id` 的成功 HTTP 响应。JSON 必须原样回显上述六个字段并增加 `state` 和 `reference`。`paid` 附唯一流水，`failed` 附 `null`，失败必须是永久未付且永远不会再执行的终态。成功时结转现金，失败时退回并按顺序抵扣欠款。超时、查无此单、未完成或字段不符均保留冻结，绝不重发。
5. jobs 定时领取到期记录，只查原号。提交前进程中断也可能导致冻结。超过 24 小时进入财务异常，运维应联系商户核对原号、恢复原网关配置并取得可信终态。不得根据“查无此单”直接释放资金，也不得绕过系统另行付款。

本地验证见 `packages/finance/payout.pg.test.ts`。使用隔离 PostgreSQL 和注入的模拟网关，未接真实资金渠道。
