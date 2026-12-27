# 商城跨浏览器回归

## 复跑

使用仓库锁定的依赖和可运行 Linux 容器的 Docker。项目脚本构建前端，启动一次性 PostgreSQL 16，验证两轮迁移，再用应用运行角色连接数据库。测试服务只监听回环地址的动态端口。

```powershell
pnpm exec playwright install chromium firefox webkit
pnpm run test:e2e
```

默认执行 Chromium 和已安装的 Firefox、WebKit。缺少可选引擎时日志会提示跳过。需要固定覆盖范围时，显式指定项目，任何未知名称、未安装或运行失败都会使命令失败。以下命令另外要求本机已安装 Google Chrome 和 Microsoft Edge。

```powershell
$env:PLAYWRIGHT_PROJECTS = 'chromium,firefox,webkit,chrome,msedge'
pnpm run test:e2e
Remove-Item Env:PLAYWRIGHT_PROJECTS
```

可只选一个项目排查。浏览器安装和执行时应使用同一缓存路径。Windows 用户自定义的路径失效时，可在当前终端设置 `$env:PLAYWRIGHT_BROWSERS_PATH = "$env:LOCALAPPDATA/ms-playwright"`。

## 检查范围

每个浏览器项目使用独立租户、独立浏览器会话与测试余额。浏览器通过本地 HTTP 调用真实应用和数据库。邮件投递在进程内模拟，无真实支付或外部邮件。

- 在 360 × 800 和 1440 × 900 两种 CSS 视口中轮换英文、韩文、日文、繁体中文、简体中文。检查语言属性、登录按钮、商品译名、购买弹窗的可访问名称、价格、取消操作和水平溢出。
- 移动宽度下用英文下单。确认服务端成功后中断回执，刷新核对语言持久化，切到韩文重试。核对两次订单请求正文完全一致，且只有一笔可退款订单。
- 切换至桌面宽度，以日文退款、繁体中文重新购买、简体中文领取，核对授权编号入口及两种宽度下的布局。
- 检查财务文件下载与上传核对、卡密密钥轮换、暂停交易及恢复、邀请注册、余额不足后充值续购、发货上限、待审核订单退款和游客邮箱登录。
- 检查未捕获脚本错误、HTTP 5xx、六个业务事件、预收款清零、销售收入 12.90 元及对账差异为零。

## 本机实测

Windows、Node 24.24.0、Playwright 1.65.1 下分批执行 `node node_modules/vite/bin/vite.js build apps/web` 和 `node scripts/test-pg.mjs --browser-only`，使用已构建的前端及 63 项迁移。各项目均在独立租户完成上述流程。

| 浏览器项目     | 版本           | 双视口五语与购买对账 |
| -------------- | -------------- | -------------------- |
| Chromium       | 159.0.8154.6   | 通过                 |
| Firefox        | 159.0          | 通过                 |
| WebKit         | 27.2           | 通过                 |
| Google Chrome  | 159.0.8154.113 | 通过                 |
| Microsoft Edge | 159.0.4402.78  | 通过                 |

排查时两个独立测试进程同时启动 WebKit，均出现页面崩溃。关闭并发后单独复跑通过。当前脚本按项目串行执行。同一台测试机请避免多个任务同时运行 WebKit。

## 证据边界

移动宽度验证使用桌面系统上的无头浏览器，未覆盖实体手机、系统键盘、触摸手势或屏幕阅读器。Playwright WebKit 不代表真实 Safari。Chrome、Edge 与 Chromium 同属一个引擎家族。五语断言覆盖关键购物路径，不能替代所有后台文案的人工母语校对。

管理端还会上传日结单、执行期末检查、确认关账，审批模拟提现并先取消、再确认提交一次，分别切换卡密、验证器和邮件密钥版本。打款网关仅由进程内模拟响应。

一次整套回归中 WebKit 在邀请注册后等待购买入口超时。脚本增加了公开商品加载、注册响应状态和登录后导航的独立断言，游客邮件只处理当前测试店铺。单独复跑 WebKit 通过。
