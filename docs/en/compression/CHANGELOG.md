**English** · [简体中文](../../zh-cn/compression/CHANGELOG.md)

# Changelog

Doc revision history for `docs/compression/`. Most recent first.

| Commit | Date | Summary |
| --- | --- | --- |
| `che.56` | 2026-12-22 | tool-definition (schema) filtering (`toolschema`, off by default): deterministically keeps the tool definitions relevant to the current turn; fail-open retry restores the full `tools` list when the model calls a dropped tool; documents client compatibility (re-sending clients like Claude Code / Kimi Code work; tool-state-caching clients should leave it off) |
| `che.55` | 2026-12-17 | read-lifecycle folding: identical re-reads collapse to a pointer without archiving; changed re-reads keep their unique protected facts and a `ccr:` reference, and fall back to keeping the original when they cannot fit the budget |
| `che.54` | 2026-12-16 | CCR original-text archive, live-zone incremental compression, per-request stats history; added operations guide (`02-operations-guide.md`) |
| `cf0c216` | 2026-08-23 | perf(compression): early-exit protected-span check in the per-line hot path (#990) |
| `878fb89` | 2026-07-27 | Add prompt and context compression pipeline (#628) |

> Older history for this content is available via `git log --follow -- docs/compression.md`.