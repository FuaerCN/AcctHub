# 本机模拟收银台

[文档目录](README.md) · [项目首页](../README.md)

公开商城的三角色模拟登录见[在线演示](worker-demo.md)。本页只介绍本机收银台测试。

在仓库根目录运行。需要 Node.js 24、已安装的项目依赖和 Docker。本入口独立于商城，生产镜像不复制这两个脚本。它不向支付机构发请求，也不需要支付密钥。模拟成功和取消分别复用支付模块的 `paid` 与 `expired` 终态，余额由真实复式账本计算，差异数来自商城对账模块。

## 一次性浏览器回归

提前准备本地镜像 `postgres:16-alpine` 和项目 Playwright 对应的 Chromium。运行 `pnpm run test:demo`（等价于 `node scripts/demo-browser.ts`）。脚本在本机随机端口创建临时演示数据库，迁移后用受限运行角色测试，结束时关闭浏览器、服务器并移除本次容器。整个过程不需要已有数据库。

## 手动操作

使用独立 PostgreSQL 实例，数据库名必须是 `accthub_demo`，运行账号必须是 `accthub_runtime`。不要在已有业务集群建演示库，项目迁移会创建集群级运行角色。下面的 PowerShell 7 示例在全新终端执行，数据库仅保存于本次容器的内存文件系统。

```powershell
$password = [Guid]::NewGuid().ToString('N')
$env:STORE_RUNTIME_PASSWORD = [Guid]::NewGuid().ToString('N') + [Guid]::NewGuid().ToString('N')
$id = docker run --rm --pull=never -d --tmpfs /var/lib/postgresql/data -p 127.0.0.1::5432 -e "POSTGRES_PASSWORD=$password" -e POSTGRES_DB=accthub_demo postgres:16-alpine
if ($LASTEXITCODE -ne 0) { throw '临时数据库启动失败' }
try {
  $port = (docker port $id 5432/tcp).Split(':')[-1]
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 500
    docker exec $id pg_isready -h 127.0.0.1 -U postgres -d accthub_demo
    if ($LASTEXITCODE -eq 0) { break }
  }
  if ($LASTEXITCODE -ne 0) { throw '演示数据库未就绪' }
  $env:DATABASE_URL = "postgres://postgres:$password@127.0.0.1:$port/accthub_demo"
  node scripts/pg-migrate.mjs
  if ($LASTEXITCODE -ne 0) { throw '迁移失败' }
  $env:NODE_ENV = 'development'
  $env:DEMO_DATABASE_URL = "postgres://accthub_runtime:$($env:STORE_RUNTIME_PASSWORD)@127.0.0.1:$port/accthub_demo"
  pnpm run demo:checkout
} finally {
  docker rm -f $id
  Remove-Item Env:STORE_RUNTIME_PASSWORD, Env:DATABASE_URL, Env:DEMO_DATABASE_URL, Env:NODE_ENV -ErrorAction SilentlyContinue
}
```

若已准备好专用实例，只需显式设置 `NODE_ENV=development` 和 `DEMO_DATABASE_URL` 后运行 `node scripts/demo-checkout.ts`。连接地址限 `127.0.0.1`，不接受查询参数。程序会核对数据库实际名称和运行角色，再创建一个全新的演示租户。该页面仅限本机所有者使用，没有登录流程，请勿转发、代理或公开演示端口。

打开终端显示的本地地址，输入 12.90 元并创建支付单，选择模拟支付成功，核对余额为 12.90 元。回到钱包后再建一笔并取消，余额应不变。重复提交同一请求号与金额会返回原支付单。已取消的支付单不能改为成功，已成功的支付单也不能被取消。按 Ctrl+C 停止。使用持久演示库时，历史演示租户会保留在该库内。
