**English** · [简体中文](../../zh-cn/compression/OVERVIEW.md)

# Compression Domain

## Scope

This domain covers the prompt and context compression pipeline that reduces request
size before cache lookup, token budgeting, and routing. It documents the
compression modes (lossless, standard, aggressive), the individual engines,
preservation guarantees and fidelity gates, per-request controls, custom
tool-output filters, CCR original-text archiving, live-zone incremental
compression, and the statistics/history/preview APIs.

## File index

| File | Description |
| --- | --- |
| [01-compression-pipeline.md](01-compression-pipeline.md) | Complete reference for compression modes, engines, fidelity gates, adaptive triggering, tool-output filters, settings APIs, and MCP tool access. |
| [02-operations-guide.md](02-operations-guide.md) | Operations guide for 1.3.20+: enabling MCP, switching to `standard`, connecting Kimi Code to `compression_retrieve`, observability, and rollback. |

## Related

- [../api/](../api/) — API reference showing `X-FreeLLM-Compress` response header.
- [../clients/](../clients/) — Coding agents that benefit from automatic compression.
- [../../zh-cn/compression/](../../zh-cn/compression/) — Simplified Chinese mirror (when translated).