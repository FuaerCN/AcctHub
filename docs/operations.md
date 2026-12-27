# PostgreSQL 商城运维与对账

[文档目录](README.md) · [项目首页](../README.md)

先按[开店与服务配置](postgres-store.md)部署独立 PostgreSQL 16 集群。公网域名参照[HTTPS 入口](postgres-edge.md)。以下命令在仓库根目录使用 PowerShell 7，针对 `compose.postgres.yaml`。使用边缘入口的环境需保持原有 Compose 叠加参数，不能另外启动一套默认服务。

## 发布检查

1. 留存当前镜像标识、代码版本、配置版本和数据库备份，确认能在隔离环境恢复。迁移按文件序号与摘要核对，不允许降级。发现来源不明的历史支付单时先核实商户，禁止给旧单批量填入默认商户。
2. 在隔离环境执行 `pnpm run check` 和 `pnpm run test:pg`。检查服务使用的镜像一致，`migrate` 正常退出，`api` 和 `jobs` 均在运行。
3. 用以下只读命令核对容器状态与 API 连接。日志可能包含业务编号，限制访问和保留范围。

```powershell
$stack = @('-f', 'compose.postgres.yaml')
docker compose @stack ps -a
docker compose @stack logs --tail 80 migrate api jobs
docker compose @stack exec -T api node -e "fetch('http://127.0.0.1:3100/readyz').then(async r=>{console.log(r.status,await r.text());if(!r.ok)process.exitCode=1})"
```

`/readyz` 检查数据库连接、非恢复状态、当前事务可写、运行角色 `accthub_runtime`、订单读取与凭证业务列写入权限，以及是否禁止自行指定入账时间和直接改余额。返回 503 时暂停引流。返回 200 仍需检查任务、真实渠道配置与公网路由。探针不验证同步副本追平情况、证书、邮件、渠道、构建版本或账本是否平衡。

## 巡检与积压

关账前按[期末检查](closing.md)复核渠道完整性。手动巡检使用 `docker compose -f compose.postgres.yaml exec -T api node scripts/reconcile.ts`。复用任务巡检，会更新水位和记录异常。发现差异、跳过占用中的店铺或执行失败时返回非零退出码。正被其他巡检占用的店铺会跳过，核对输出中的 checked 数与各店最近巡检时间。

[任务进程](../apps/jobs/main.ts) 启动后分别运行各循环。下表是一次执行结束后到下次开始的目标间隔，不能当作处理完成时限。

| 间隔          | 处理内容                                               | 需要关注                                       |
| ------------- | ------------------------------------------------------ | ---------------------------------------------- |
| 空闲时约 1 秒 | 订单时间线                                             | `jobs` 中的超时租约、`dead` 与 `unknown`       |
| 5 秒          | 邮件、出站 Webhook                                     | 到期未处理数量是否持续增长，投递端是否可达     |
| 15 秒         | 未成团退款、到货提醒                                   | 已过截止时间仍开放的团与反复失败日志           |
| 30 秒         | Stripe 充值补查、链上核验与托管查单、运营告警          | 没有关联收银单的未知请求、`review_needed` 标记 |
| 60 秒         | 提现查单、Stripe、支付宝、易支付退款复核及席位到期提醒 | 冻结款长期未决、临近到期的通知                 |
| 15 分钟       | 按租户核对余额、订单及业务凭证                         | 管理页最近巡检为空、超过 35 分钟或异常数大于零 |
| 1 小时        | 拉取上一 UTC 日的[渠道日结单](integrations.md)         | 漏单、金额差异、上游未生成或请求失败           |

管理员从财务期间页查看最近结果与十批异常，从操作审计按异常分类筛选历史批次。样本只用于定位，数量以 `issues` 为准。异常持久化并写任务日志，启用邮件后通知管理员。任务进程本身失联仍需外部监测。任务执行失败不会推进该租户的巡检时间。

以下查询只返回租户、数量与状态。通过受控的只读连接执行，按需限制到目标租户。`ready` 不一定是积压，需结合到期时间与连续观测判断。

```sql
SELECT t.slug, f.checked_at, f.issues,
       f.checked_at IS NULL OR f.checked_at < now() - interval '35 minutes' AS stale
FROM tenants t LEFT JOIN finance_status f USING (tenant)
ORDER BY f.checked_at NULLS FIRST;

WITH queues AS (
  SELECT tenant, 'timeline' AS queue, status, available_at AS due FROM jobs
  UNION ALL SELECT tenant::text, 'mail', status, due_at FROM mail_outbox
  UNION ALL SELECT tenant::text, 'hook', status, due_at FROM hook_deliveries
)
SELECT tenant, queue, status, count(*) AS total, min(due) AS oldest
FROM queues
WHERE status IN ('dead','unknown') OR (status IN ('ready','leased') AND due <= now())
GROUP BY tenant, queue, status ORDER BY tenant, queue, status;

SELECT tenant, count(*) AS unresolved, min(created_at) AS oldest
FROM stripe_returns WHERE resolved_at IS NULL GROUP BY tenant;
```

Webhook 表会捕获订单事件。核对积压前先确认 `STORE_HOOKS` 中配置的租户和起始时点 `since`，未启用或早于起始时点的事件不会投递。收件端按事件 ID 去重，不能依赖到达顺序。投递失败进入 `dead` 后，可在管理页核对目标和代次再发起重试。邮件过期或达到重试上限会清除密文，找回码应重新申请。

## 财务口径与异常处置

- 按 UTC 入账日汇总，界面截止日包含当天，接口截止日不包含当天，最多 366 天。销售额已扣已领取撤销。报表利润为净销售加等级收入，减去销售成本、质保成本、充值码费用、消费金净费用和净佣金，未包含完整税费与银行费用。不得再次从利润扣钱包退款、采购或提现。
- 先确定租户、订单或充值 ID、事件时间和最近巡检批次。检查原业务记录、关联凭证、余额投影及外部回执。异常未复现时也需核对时间窗口。不得删除凭证、直接改余额、重写迁移记录或通过重复充值掩盖差异。
- **普通订单**。未领取时先核对当前状态，再按原因退款。拼团等待成团或系统超时退款。已领取商品例外撤销会退钱包、追回佣金并保留历史成本，不能收回已泄露的凭据。
- **Stripe**。创建收银单响应丢失时使用原请求号，在允许恢复的时间内重试。超过恢复窗口或长时间未确认时核实商户、模式、会话与支付流水。原路退款先冻结钱包，未知结果仅查原退款。超过 24 小时未决会被巡检列出，未找到退款不代表可解冻。
- **支付宝与易支付**。核对原商户、订单金额和回调结果，可由用户主动查单。原路退款冻结后仅按原号查单。未收到可验证的终态前，禁止手动释放余额或创建另一笔退款。
- **USDT**。逐笔独立核对网络、代币合约、收款地址、金额、归属、区块时间、确认数和事件序号。仅凭哈希不能确认到账。启用 RPC 后由任务核对，按[链上核单与托管退款](../packages/usdt/README.md)处理在途记录。
- **提现与采购**。按[打款模式](payout.md)核对原申请、收款人和金额。网关结果未知时禁止转人工重付。登记打款前核对实际支付及唯一回执。已批准提现只有确认未付款后才拒绝。采购遇到 `unknown` 或 `review` 时核对原上游请求，不因查不到订单就改源重购。

## 暂停与恢复

管理员在交易开关记录原因并提交当前版本，暂停新订单、采购、提现申请和审批。暂停不取消已发出的外部请求，不阻断充值回调、已有订单领取与退款或已完成打款的登记。交付上限单独配置，所有渠道按店铺统计首次领取，预留只预检，领取时复核。`capacity=0` 表示无限额，不能用于停发。

需要全面停写时由运维隔离入口及后台任务，记录中断时间、在途操作与待重试通知。恢复前先核对停机窗口内的外部收付，再逐步启用服务和交易，复查巡检与队列。

## 备份与恢复演练

使用[独立归档工具](archive.md)保留经读回核对的备份与编号，对应[托管密钥版本](custody.md)独立保管。

- 分别保管数据库备份、角色与授权、对应版本镜像、应用配置、卡密与验证器和邮件密钥。备份不应写入仓库或公开目录。使用边缘入口时另备份证书卷。
- 在隔离网络的新集群演练恢复。先准备对应角色与权限，恢复数据和迁移记录，确认与目标镜像一致。保持外部收付、发信和 Webhook 隔离，避免历史任务重发。禁止在演练库连接真实商户。
- 对比迁移摘要、各租户订单状态数、凭证笔数与金额、钱包余额、未决采购与退款。验证受限账号权限和样本凭据可解密，记录恢复耗时、备份时间与缺口。历史备份无法自动反映后续外部支付，切回前需逐笔补核。
- 未提供一键历史数据迁入或生产回滚。应用镜像与迁移不匹配时，不能通过直接替换旧镜像或删除数据卷回退。

## 故障演练

使用外部高可用集群时，先阅读[仲裁与写入隔离](quorum.md)。不要在自动选主过程中并行手工提升节点。API 和任务启动时只对短暂连接错误等待约一分钟，配置和密钥错误会直接失败。

单库受控切换时，在隔离环境运行 [主备分区与恢复](../scripts/lab/README.md)。生产切换应首先停止写入方和任务，核对复制位置并隔离旧主库。无法证明隔离时禁止提升，不能确认追平时明确评估数据缺口。提升后重新指向唯一写库，恢复任务，按原请求号核查不确定交易，完成账本核对并重建同步副本。入口恢复不说明后台任务和冗余已经恢复。参见 [PostgreSQL 故障切换](https://www.postgresql.org/docs/16/warm-standby-failover.html)。
