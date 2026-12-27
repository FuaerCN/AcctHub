---

name: testing-and-delivery
trigger: always_on
description: AcctHub 自动化测试金字塔、质量门禁、分批交付与提交前核查规范。
---

运行 pnpm run check。资金路径增加真实 PostgreSQL 事务和并发测试，用户流程增加浏览器测试。镜像改动需验证迁移、受限账号和应用就绪。不得使用生产库或真实商户进行自动测试。
