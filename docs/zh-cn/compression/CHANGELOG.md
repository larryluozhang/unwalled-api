[English](../../en/compression/CHANGELOG.md) · **简体中文**

# 压缩域 —— 变更日志

`docs/compression/` 的文档修订历史。最近的在前。

## 2026-12-16 —— CCR 原文存档、Live-zone 增量压缩、按请求统计落库

- **che.54** `docs(compression): CCR original-text archive, live-zone incremental compression, per-request stats history` — 有损引擎删除工具输出前存档原文，压缩结果附 `ccr:<hash>` 引用；`liveZoneOnly` 默认开启保护上游 prompt-cache 前缀；新增 `GET /api/compression/history`。
- **che.54** `docs(compression): add operations guide (02-operations-guide.md)` — 补充 1.3.20 部署后的启用、客户端 MCP 接入、排障与回滚步骤。

## 2026-08-23 —— 领域创建

- **36850e8** `docs(compression): fold pipeline guide into compression domain` — `docs/compression.md` → `docs/en/compression/01-compression-pipeline.md`，补 `OVERVIEW.md` + `CHANGELOG.md`。（经 #979 合入）
