# PostgreSQL 商城首批交付

当前仅用于本地验收。旧 Workers 仍是原发布入口。新商城使用独立空库、独立路由和独立会话，无双写、旧表读取或兼容 API。禁止将演示库用于生产。初始化 SQL 仅在空数据卷首次启动时运行。

## 一次性验收

使用项目指定的 Node、pnpm 和已启动的 Docker。安装依赖及 Playwright Chromium 后执行以下命令。

```powershell
pnpm run arch:check
pnpm run test:pg
```

测试脚本创建随机本地端口、内存数据目录和独立 PostgreSQL 16 容器，退出时删除本次容器。浏览器连接临时 Node 服务。常规 Vitest 单独覆盖金额内核。

## 本机试用

在 PowerShell 7 中执行。密码只在当前终端生成，请保留同一会话。如果使用已有演示卷，需使用首次初始化该卷时的密码。

```powershell
$env:STORE_PASSWORD = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(24))
$env:DATABASE_URL = "postgres://postgres:$($env:STORE_PASSWORD)@127.0.0.1:55432/accthub_demo"
docker compose -f compose.store.yaml up -d --wait
pnpm run store:build
pnpm run store:demo
pnpm run store:api
```

在 http://127.0.0.1:3100 输入演示脚本输出的一小时会话串。每次运行演示脚本都会新建独立租户、50 元测试余额和三份授权。另一个继承同一 DATABASE_URL 的终端可运行 `pnpm run store:jobs` 写入订单时间线。购买、退款和领取均由主事务完成，不依赖任务消费进度。结束时用 Ctrl+C 停止两个进程，执行 `docker compose -f compose.store.yaml down` 停库，卷默认保留。

## 交易约定

- 当前仅支持自营数字授权，每单一份。订单号作为账户绑定授权的标识，不能凭编号单独兑换。没有接入第三方商品或真实卡密。
- 提交购买须携带看到的价格和唯一请求号。价格变化须重新确认。同一买家的同一请求号只能对应同一商品和价格，重试返回当前订单。结果不确定时在原弹窗重试，刷新后先核对订单。
- 购买从钱包转至待履约款并占用名额。领取时确认销售收入及成交成本。未领取可原额退回钱包并释放名额。领取与退款竞争同一终态。该规则只适用于本地示范商品。
- 账本按人民币分记账，单凭证一借一贷。分户余额和业务凭证分开核对。任务按到期时间和租户轮询，执行代次阻止旧任务提交。
- 商城只展示最近一百笔，待领取优先。测试会话仅在当前页面内存中使用，退出清空本地状态。

## 尚未切换的范围

生产身份体系、代理和总控、外部支付与退款、分润提现、上游履约、营销、真实库存、会计期间、外部对账、正式数据库角色与迁移、备份恢复、容量与发布演练均未完成。旧系统仍承担原有功能。进入真实交易前需逐项验收，存量资金与未完成订单须单独核清。
