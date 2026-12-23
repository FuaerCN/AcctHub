# 安全策略

AcctHub 涉及支付网关签名验证、用户资金钱包、代理分润结算与虚拟卡密资产管理。我们高度重视系统与用户数据安全。

## 漏洞上报

如果您发现了安全漏洞（如越权访问、金额精度或并发双花缺陷、支付回调绕过、凭证泄露等），**请勿直接在公开 Issue 中披露漏洞细节**。

请通过仓库维护者指定的私密渠道提交报告（如 GitHub Private Vulnerability Reporting），建议在报告中包含：

- 受影响的代码路径、接口地址或功能模块；
- 最小可复现步骤或概念验证说明；
- 潜在安全影响评估与可选修复建议。

维护者将在收到报告后尽快核实并推送安全补丁。

## 生产安全基线说明

项目在运行时内置了多层安全强约束，部署生产或预发环境时请务必遵守：

1. **环境标识与沙盒隔离**：`APP_ENV` 设为 `production` 或 `staging`，且 `SANDBOX_MODE` 严禁为 `"true"`。沙盒直充、演示收银台与仿真货源路由在非开发模式下全部拒绝访问。
2. **高强度密钥管理**：`JWT_SECRET`（≥ 24 字符）、`ADMIN_SECRET`、`DATA_ENCRYPTION_KEYS`、`DATA_FINGERPRINT_KEY` 以及可选的 `TURNSTILE_SECRET`、`LEGACY_VAULT_SECRET` 仅允许通过 `wrangler secret put` 加密绑定，严禁明文写入 `wrangler.toml` 或代码仓库（`preflight-deploy.mjs` 会自动拦截）。
3. **密钥轮换**：支持在保留旧密钥读取能力的前提下在线滚动升级卡密与凭证密钥，详情见 [部署与配置指南](./docs/deployment.md)。
4. **外网请求与内容净洗**：后台配置的上游 API 与出站 Webhook URL 均内置 SSRF 防护校验；富文本内容在前端经 `DOMPurify` 清洗；CSV 导出内置防公式注入转义。
