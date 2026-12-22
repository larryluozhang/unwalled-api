[English](../../en/compression/CHANGELOG.md) · **简体中文**

# 压缩域 —— 变更日志

## 2026-12-22 —— 工具定义（Schema）筛选（`toolschema`，默认关闭）

- **che.56** `feat(compression): tool-definition schema filtering with fail-open recovery` — 工具数多、Schema 体积大时按当前轮次确定性筛选保留相关工具定义；模型调用被筛工具时自动恢复完整 `tools` 并重发一次；记录客户端兼容性（每轮重发完整列表的 Claude Code / Kimi Code 等透明可用，缓存工具状态者应保持关闭）。

`docs/compression/` 的文档修订历史。最近的在前。

## 2026-12-17 —— read-lifecycle 折叠优化（相同重读指针化、变化重读保留关键事实）

- **che.55** `feat(compression): read-lifecycle identical-fold pointer + changed-read unique-fact preservation` — 相同内容（或规范化后相同）的重复读取折叠为指向后续完整副本的短指针且不产生存档；内容已变化的重读保留独有关键事实并附 `ccr:` 引用以便恢复，超出附加预算时保留原文本不折叠，避免整条引擎输出被保真门丢弃。

## 2026-12-16 —— CCR 原文存档、Live-zone 增量压缩、按请求统计落库

- **che.54** `docs(compression): CCR original-text archive, live-zone incremental compression, per-request stats history` — 有损引擎删除工具输出前存档原文，压缩结果附 `ccr:<hash>` 引用；`liveZoneOnly` 默认开启保护上游 prompt-cache 前缀；新增 `GET /api/compression/history`。
- **che.54** `docs(compression): add operations guide (02-operations-guide.md)` — 补充 1.3.20 部署后的启用、客户端 MCP 接入、排障与回滚步骤。

## 2026-08-23 —— 领域创建

- **36850e8** `docs(compression): fold pipeline guide into compression domain` — `docs/compression.md` → `docs/en/compression/01-compression-pipeline.md`，补 `OVERVIEW.md` + `CHANGELOG.md`。（经 #979 合入）
