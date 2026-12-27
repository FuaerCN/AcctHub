# USDT 入账与托管退款

## 部署边界

API 和任务进程使用同一份 `USDT_NETWORKS` JSON 数组。每个网络最多出现一次，以下为字段说明。收款地址和合约是部署方明确核实的配置，不从用户表单读取。配置修改不会重写已签发的报价。迁移 051 之前的报价仍需人工审核。

| 字段              | 含义                                                                                                                              |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| network           | TRC20、ERC20 或 BEP20                                                                                                             |
| address、contract | 收款地址、代币合约。TRON 使用 Base58Check，EVM 使用 0x 加四十位十六进制                                                           |
| confirmations     | 所需确认数，正整数。自动核验取报价快照与当前配置中较大的值                                                                        |
| cnyRate           | 每 USDT 折合人民币，四位小数的字符串。未设置在线报价密钥时使用                                                                    |
| rpc               | 可选的受信任 HTTPS 节点。TRON 填提供 JSON-RPC 和 Solidity HTTP 接口的源，不带尾斜杠。EVM 填完整 JSON-RPC 地址。省略则使用人工核验 |

API 可设置 `COINGECKO_DEMO_KEY`，通过 [Demo 密钥请求头](https://docs.coingecko.com/demo/reference/authentication)读取 [CoinGecko 现价](https://docs.coingecko.com/demo/reference/simple-price)，查询 tether 对人民币、四位小数及更新时间。超过 180 秒、未来时间、网络失败或格式异常均拒绝新报价。已出具报价保留汇率和金额快照，同一请求重放不重新询价。报价有效期 20 分钟，按四位小数精确转账。相同网络和地址同时有效的报价不能复用同一尾数。

## 自动核单

用户提交交易哈希后，任务进程按哈希查链。未提交哈希时不会扫描钱包。转账发生时间须位于报价窗口内，可以在报价截止后补交已经付款的哈希。只接受匹配合约、收款地址、完整金额且唯一的 Transfer 事件。以网络、哈希、交易内日志序号唯一入账。自动订单不允许人工直接填金额确认，管理员可重新排队或拒绝。连续核验 96 次未成功后停止自动重查，保留人工处理入口。

| 网络  | 校验依据                                                                                                                                                                                                                                                                       | 支持的合约精度 |
| ----- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------- |
| TRC20 | [主网链号](https://developers.tron.network/reference/eth_chainid)、[固化回执](https://developers.tron.network/reference/gettransactioninfobyid-1)、[最新固化块](https://developers.tron.network/reference/getnowblock)、[事件格式](https://developers.tron.network/docs/event) | 6              |
| ERC20 | [以太坊 JSON-RPC](https://ethereum.org/developers/docs/apis/json-rpc/) 主网链号 1、成功回执、最新高度和规范区块哈希                                                                                                                                                            | 6              |
| BEP20 | [BNB Smart Chain 主网](https://docs.bnbchain.org/bnb-smart-chain/developers/wallet-configuration/) 链号 56，核对同类 EVM 回执                                                                                                                                                  | 18             |

启用前核实 [Tether 支持的网络和合约](https://tether.to/en/supported-protocols/)。BSC 的 [Binance-Peg BSC-USD](https://bscscan.com/token/0x55d398326f99059ff775485246999027b3197955) 是独立的锚定资产，须由运营方确认是否接受及是否沿用 tether 报价。服务信任配置的链节点，不持有区块链私钥。

## 托管适配网关契约

以下为本项目定义的接口。使用前须由部署方接入实际托管机构并完成独立联调。API 和任务进程配置 `USDT_CUSTODY_ORIGIN`（无尾斜杠的 HTTPS 源）与 `USDT_CUSTODY_TOKEN`，仅以 Bearer 发送，禁用重定向。不要在商城配置钱包私钥。管理员确认付款人可控制原地址后，可对自动核验入账记录申请一次全额退款。交易所归集、合约中转等不保证能收到原路退款，须先独立核实。不可由用户指定退款地址。

1. 事务把原人民币分值从买家余额冻结至 `usdt_refund_pending`，余额不足时整笔回滚。提交后仅发一次 `POST /v1/refunds`，以充值 UUID 作为 `Idempotency-Key`。JSON 字段为 `id`、`tenant`、`network`、`contract`、`source`、`destination`、`units`、`deposit`。其中 source 是原收款地址，destination 是链上原付款地址，units 为万分之一 USDT 的整数字符串，deposit 为不带 0x 的原交易哈希。托管方须按 id 持久去重，转账手续费不得从退款金额扣除。
2. 只以认证的 `GET /v1/refunds/{id}` 查询结果推进状态。响应须逐项回显上述字段。成功须附 `state="paid"` 和 `txid`，任务进程再次核对链上反向转账方向、金额、时间和确认数，通过后才结清冻结。托管方应从原收款地址直接发回。
3. 仅 `state="failed"`、`final=true`、`broadcast=false`、`txid=null` 一并成立才解冻，网关必须保证该单永不再广播。其他响应、超时、查无记录、回执不一致都保持冻结并只按原号查询。冻结提交后进程若在发出请求前中断，应由运营人员凭原号联系托管方核实最终结果，不可另建退款。切换网关前须结清原网关未决单。

测试通过临时 PostgreSQL 实例和进程内模拟节点、报价及托管网关完成。没有主网或真实托管转账验证。
