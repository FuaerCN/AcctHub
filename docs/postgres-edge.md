# 可选的 HTTPS 域名入口

[文档目录](README.md) · [项目首页](../README.md)

在 [PostgreSQL 商城](postgres-store.md) 的 Compose 部署上叠加 `compose.edge.yaml`。使用支持 `!reset` 的 Docker Compose。叠加后 API 的宿主机端口映射取消，只有 Caddy 发布 TCP 80 和 443。独立的 Node 容器离线生成配置，Caddy 只读挂载配置，在 API 就绪后才启动。

## 部署前

- `STORE_ORIGIN` 指定主站 HTTPS 源，不带端口、路径或尾斜杠。未映射到店铺的主站允许选择店铺。
- `SITE_HOSTS` 沿用 API 的 JSON 映射。仅加入已核验归属的完整小写 DNS 名称。国际化域名先转为 ASCII。禁止通配符和 IP。域名配置有误时，生成器报错退出。
- 每个正式域名的 A 记录及已配置的 AAAA 记录都应指向入口。确保 TCP 80 和 443 可达并允许 Caddy 向证书机构发起请求。启用 OIDC 时另按[身份配置](../packages/oidc/README.md)登记回调主域。

## 多节点引流

可用 `STORE_API_NODES='["api:3100","api-b:3100"]'` 指定有序列表，默认只有 `api:3100`。支持 1 至 16 个不重复的小写主机名或 IPv4 加端口。部署方须提供可达的受信私网、相同的租户配置与密钥，并逐节点确认代理来源地址。入口到 API 使用 HTTP，跨机器应走受保护的内部网络。Compose 仅创建一个 API，首次启动仍等待本地 API 就绪，额外节点和入口自身冗余由部署方配置。

多节点时使用 [Caddy 主动检查](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy)，每 2 秒请求一次 `/readyz`，超时 1.5 秒，按顺序使用首个健康节点，首选恢复后自动回切。检测窗口内可能短暂失败，入口不主动重发交易。收到 503 或连接中断时保持原请求号核查，避免重复扣款。探针不能完成数据库选主或阻止双写，操作顺序见[故障演练](operations.md)。

## 可选的 IP 拒绝规则

只在 API 部署环境设置 `STORE_DENY_CIDRS`。可混用逗号分隔的单个 IPv4、IPv6 地址及对应 CIDR，例如 `192.0.2.9,198.51.100.0/24,2001:db8:1::/48`。空值关闭规则。配置在启动时解析，非法条目会阻止启动，修改后需重建 API 容器。命中规则时返回 HTTP 403。

- 直连 Node 时保持 `STORE_EDGE_PROXY_IP` 未设置，按 TCP 连接的对端地址判定，忽略客户端提供的来源头。经过 NAT 后只能识别到达 Node 的对端，请先确认实际网络拓扑。
- 叠加入口时，专网 `STORE_EDGE_SUBNET` 默认 `172.30.248.0/28`，Caddy 使用固定的 `STORE_EDGE_PROXY_IP`（默认 `172.30.248.2`），API 使用 `STORE_EDGE_API_IP`（默认 `172.30.248.3`）。更换专网时同步指定网段内两个不同且未占用的地址，避免与宿主机、VPN 和其他容器网络重叠。专网允许 Caddy 访问证书机构。
- Caddy 会用连接对端 [remote_host](https://caddyserver.com/docs/caddyfile/concepts#placeholders) [覆盖上游请求头](https://caddyserver.com/docs/caddyfile/directives/reverse_proxy#headers) `X-AcctHub-Client-IP`。Node 仅在 TCP 对端与指定 Caddy 地址完全匹配时使用该单一地址，不解析转发链。启用规则后，代理来源缺失或格式不正确均拒绝请求。若前面还有负载均衡器或 CDN，此时识别到的是该设备地址，终端地址策略应部署在最外层可信入口。
- GET `/readyz`、Stripe 与支付宝 POST 回调、易支付 GET 通知和返回页继续走原有处理流程。渠道验签和业务核对仍由对应模块执行。

## 离线核对

以下 PowerShell 示例只使用保留域名。最后一条命令需要预先缓存 Caddy 镜像，禁止自动拉取、联网或监听公网端口。

```powershell
node --test scripts/store-edge.test.mjs
$env:STORE_ORIGIN = 'https://main.invalid'
$env:SITE_HOSTS = '{"shop.invalid":"main"}'
node scripts/store-edge.mjs
node scripts/store-edge.mjs | docker run --rm -i --network none --pull never caddy:2-alpine caddy adapt --config - --adapter caddyfile
```

## 正式启用和更新

在单独的部署终端中设置正式配置。先检查合并结果，再启动。启动将开放公网端口并自动申请、续期证书。

```powershell
$stack = @('-f', 'compose.postgres.yaml', '-f', 'compose.edge.yaml')
docker compose @stack config --quiet
docker compose @stack up -d --build
docker compose @stack logs edge-config edge
```

更新或移除域名时，先执行 `docker compose @stack stop edge`，再应用新配置并重新执行上述检查与启动命令。期间入口会短暂不可用。这样可避免旧代理和新租户映射并存。仅重启 Caddy 不会重新生成白名单。未知 Host 返回 421 或在 TLS 握手阶段被拒绝。

保留 `edge_data` 中的证书、私钥及证书机构账户资料，限制卷与备份访问权限。`edge_config` 存放生成的 Caddyfile，`edge_state` 存放 Caddy 配置状态。切勿使用 `down -v` 更新部署，它还会删除商城数据库卷。

## 隔离环境证书演练

执行 `pnpm run test:acme`。测试从固定镜像摘要启动独立 [Pebble 测试签发服务](https://github.com/letsencrypt/pebble)，仅在禁用外网的网络中为示例域名分配别名。入口使用正式域名路由和反代配置，实验中单独指定 [ACME 服务、信任根及扫描周期](https://caddyserver.com/docs/caddyfile/options)。不使用跳过域名验证的参数。

证书有效期设置为 90 秒。独立探针仅信任该轮测试签发的根证书，每次建立新的 TLS 连接，要求续期期间请求成功，且到期前证书序列号改变、有效期延长。仅用于验证协议与入口切换。上线仍需核对公网域名解析、端口连通性、正式签发机构的政策与配额。实验 CA 和短周期配置不进入正式入口。
