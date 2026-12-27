# AcctHub 文档

[项目首页](../README.md) · [变更记录](../CHANGELOG.md) · [安全反馈](../SECURITY.md)

[版本选择、切换与回退](release.md) · [历史版本差异](features.md)

## 开店与运营

1. 阅读[功能与流程对照](features.md)，确认存量账户、资金和订单的切换边界。
2. 按[部署与首次开店](postgres-store.md)建立租户，配置[站点映射](../packages/sites/README.md)、[域名和 HTTPS](postgres-edge.md)及[第三方登录](../packages/oidc/README.md)。
3. 使用[在线模拟账号](worker-demo.md)或在隔离环境试用[演示收银台](demo.md)，再按[渠道接入](integrations.md)配置收款和核对。
4. 上线后按[巡检手册](operations.md)检查任务与差异，再执行[关账](closing.md)。

## 日常使用

- 买家可查阅[游客找回与升级](guest.md)、[收银台与售后](checkout.md)、[我的资产](assets.md)及[通知中心](notifications.md)。
- 商家可查阅[工作台与客户](desk.md)、[商品与供应](supply.md)、[成交计价](pricing.md)和[购买表单](forms.md)。
- 接入方从[开发者中心](developer.md)获取接口契约与示例。

## 对接业务

| 目标           | 入口                                                                                                                          |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| 接口和通知     | [接口参考](api-reference.md) · [业务回调](../packages/hooks/README.md)                                                        |
| 商品供应与分销 | [上游采购](../packages/upstream/README.md) · [分销](../packages/reseller/README.md) · [推广](../packages/referrals/README.md) |
| 资金核对       | [链上核单](../packages/usdt/README.md) · [提现网关](payout.md) · [结算演练](settlement-lab.md)                                |

## 运维与恢复

- [密钥轮换](keys.md) · [密钥托管与发布](custody.md)
- [数据库仲裁](quorum.md) · [双站接管](regions.md) · [独立归档与恢复](archive.md)

## 开发与验收

[工程边界](architecture.md) · [贡献指南](../CONTRIBUTING.md) · [多浏览器回归](browser.md) · [隔离实验](../scripts/lab/README.md) · [验收证据与限制](review.md)
