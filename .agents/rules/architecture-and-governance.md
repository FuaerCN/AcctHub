---

name: architecture-and-governance
trigger: always_on
description: AcctHub 全栈架构分层、Drizzle ORM、Zod 契约、TanStack Query 与架构红线规范。
---

模块依赖在 scripts/store-guard.mjs 声明，禁止循环、越层和未声明动态引用。接口只负责鉴权、解析、调用和响应。新增模块同步维护架构文档。
