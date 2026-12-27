# AcctHub 工程约束

使用简体中文编写说明、注释和提交信息。Windows 使用 PowerShell 7。修改前核对 Git 状态和差异，保留用户改动。细则见 .agents/rules 和 [架构](docs/architecture.md)。

- 使用项目固定 Node 与 pnpm。apps/web 负责 React、Vite 与 TanStack Query，apps/api 负责 Hono 接口，apps/jobs 负责异步任务，packages 按领域组织。
- 数据库使用 PostgreSQL 16 和 Drizzle。结构变更只追加 packages/database 有序 SQL，禁止运行时建表、改写已执行迁移、用管理账号运行 API 或任务。
- 路由校验身份与输入，业务函数持有事务。共享契约保持纯净，界面请求经统一客户端。五语同时更新，检查移动端和异常状态。
- 禁用 any、@ts-ignore 及不安全自动修复。禁止在仓库、日志或测试报告中写入真实密钥与凭据。
- 提交前运行 pnpm run check，相关镜像及部署变更另作隔离验证。测试结束释放进程和临时容器。未经授权不推送、不部署。
