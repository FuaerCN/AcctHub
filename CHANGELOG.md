# 更新日志（Changelog）

本文档记录 AcctHub 的重要版本演进、功能里程碑与工程变更。

## [Unreleased]

## [0.1.0-beta.1] - 2026-11-30

> [!NOTE]
> 当前为公开测试（Beta）版本：已完成全栈多轮交叉审计、资金账本与安全加固及 426 项单测 / 53 项真实 D1 运行时测试 / 36 项端到端全闭环验收。建议先在 Staging 或沙盒环境结合真实支付商户号充分验证后再承接生产资金交易。

### 新增特性与公开演示体验

- **公开演示安全护盾与自动重置**：新增 `PUBLIC_DEMO_MODE` 演示站防破坏护盾与 `demo` 环境部署配置，支持每日 UTC `19:00`（北京时间 `03:00`）自动清空 55 张演示表并恢复原始种子数据，配套手动重置工作流与在线演示体验站点。
- **结账只读同源试算接口**：新增 `POST /api/storefront/checkout/preview` 结账只读试算接口并扩展优惠券预检契约，实现分站商品、拼团、推广金与拿货底价钳位的前后端 100% 同源算价。

### 全栈质量体检、加固与文档对齐

- **资金安全与核心链路加固**：完善拼团原子退款与推广金/优惠券回滚、分站直收 `tenant_direct_collect` 两段式扣底价与后段 `b2b_api` 结算、秒杀并发防超卖回滚、代理退佣欠款（`receivable_amount`）FIFO 自动核销、`refund.repo.ts` 与 `setup.repo.ts` 全量 Drizzle ORM 改造及代理祖先链批量查询优化。
- **管理端与外围安全防线**：补全管理端接口 Zod 校验与受保护系统键防篡改、`admin.overview.repo.ts` 重查询瘦身、管理员 2FA 防重放与防覆写、OAuth/SSO 越权拦截及出站 HTTP/Redirect SSRF 防护。
- **前端契约收口与体验修复**：将前端 DTO 全面收敛至 `@shared/contracts`、收口服务端状态至 TanStack Query v5、修复结账幂等 `proof` 状态机与同实例切品隔离、同步分站秒杀前零售价 `pre_flash_price` 与拿货底价钳位后的规格会员价 `member_price`，并消除生产打包混导 Chunk 告警。
- **发布链与架构守卫加固**：修复 `GET /api/health` 补充 `sandbox_mode` 字段对齐 `release-health.mjs`、修复 `vite.config.ts` `staging` 与非密变量保留逻辑、补全 CI `wrangler deploy --env` 与 `preflight-deploy.mjs` / `operational-check.mjs` 检查；升级 `arch-guard.mjs` 实现全大小写 `.prepare(`、`src/{features,components,pages}/` 裸 `fetch(` 及 `*.service.ts` 运行时 `drizzle-orm` 硬门禁，完成全库 16 份 Markdown 文档交叉一致对齐，并同步完善发布链/分站定价回归测试。
- **E2E 稳定性修复与核心商业全闭环覆盖**：在 `tests/e2e/browser-fixture.ts` 中落地离线 Google Fonts CSS 测试桩与全局控制台零报错/无未捕获异常自动断言，修复既有 10 份 E2E Spec 弹窗拦截与状态污染隐患并扩展受控 GitHub OAuth 测试桩；新增 `admin-ops-closed-loop.spec.ts`、`commerce-modes.spec.ts` 与 `payment-channels-and-account-security.spec.ts` 共 10 项端到端闭环（覆盖退款追缴欠款、代理提现核销/打款/驳回、风控订单放行、拼团合租、选号加价、组合套餐、限时秒杀、Stripe/USDT/支付宝当面付收银台与 `risk_review` 停轮询、重置密码及 GitHub OAuth 绑解绑），同步修复 `AsyncCashierModal` 订单已付款但交付终态失败时误触发 `onPaid` 关窗的问题（当前覆盖 13 个 E2E 文件共 36 项端到端用例）。

## [0.1.0-alpha.1] - 2026-11-24

> [!WARNING]
> 当前为早期初版开发预览版本，尚存在已知及潜在 Bug，**不建议直接用于正式生产环境或承载真实资金交易**，推荐用于架构研究与本地沙盒体验。

### 新增特性与架构交付

- **边缘原生全栈架构**：前端基于 React 19 + Vite 6 + Tailwind CSS v4 + TanStack Query v5 + React Router v7，后端基于 Cloudflare Workers + Hono 4 + Drizzle ORM + Zod 4 与 Cloudflare D1（SQLite）。
- **多形态自动发卡引擎**：支持卡密库存、选号下单、限时秒杀、隐藏口令、组合套餐、拼团合租、阶梯批发价与私有自营商品。
- **多级白牌分站体系**：支持最多 3 级代理架构、自定义域名（Cloudflare for SaaS）、分站独立收款直收隔离与 B2B Open API。
- **多元支付与多上游容灾**：内置易支付、支付宝当面付（RSA2）、Stripe、USDT（TRC20 / ERC20 / BEP20）与钱包余额支付，支持多货源主备切换、独立验签与断线续查。
- **安全防线与资金守恒**：实现原子扣库/扣款防超卖、AES-256-GCM 静态加密与密钥轮换、5 维风控熔断、管理员 TOTP 2FA 及 7 项财务对账巡检。
- **全站 5 语种与多币种**：按业务域懒加载 `zh-CN` / `zh-TW` / `en` / `ja` / `ko` 语言包，并支持多币种实时展示换算。

### 工程治理与自动化门禁

- 建立 Biome 零警告检查、TypeScript 严格类型检查、`arch-guard.mjs` 分层守卫与 `migrations/` 基线校验。
- 配套真实 `workerd` D1 事务集成测试、26 项 Playwright 端到端闭环验收以及 GitHub Actions 自动 CI 与打标打包工作流。
- 完善简体中文 Conventional Commits 提交规范校验（`.githooks/commit-msg` 与 `.gitmessage`）。
