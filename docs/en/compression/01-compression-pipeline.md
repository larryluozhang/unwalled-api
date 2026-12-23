**English** · [简体中文](../../zh-cn/compression/01-compression-pipeline.md)

# Prompt compression

[← Back to README](../README.md) · [Documentation index](../README.md) · [API reference](../api/01-rest-api.md)

Long coding-agent sessions repeatedly send system prompts, file reads, command output, and tool schemas. FreeLLMAPI can shrink that request context before cache lookup, token budgeting, and routing, so the router sees the reduced estimate and more small-context models remain eligible. Provider responses are never rewritten.

The same pipeline runs on Chat Completions, Responses, Anthropic Messages, and Anthropic token counting. Compression is **off by default**.

## Enable it

Choose a mode under dashboard **Settings → Prompt compression**, or bootstrap the mode with:

```env
FREELLMAPI_COMPRESSION=lossless
```

Once settings have been saved in the dashboard, the stored setting takes precedence over the environment value.

| Mode | What runs |
| --- | --- |
| `off` | No request rewriting. This is a master switch; a request header cannot enable it. |
| `lossless` | Repeated-block deduplication, whitespace hygiene, and reversible homogeneous-JSON table encoding. |
| `standard` | Lossless engines plus command-aware tool-output filtering, stale file-read supersession, and optional tool-definition (schema) filtering (off by default). |
| `aggressive` | Standard engines plus older-turn condensation, lexical relevance filtering, an optional hard token target, and tool-definition (schema) filtering (off by default). |

The dashboard also controls each engine independently, the estimated-token auto-trigger, target size, stable-prefix freezing, and whether repository-local filters are trusted.

## Per-request control

Send one of these values with `X-FreeLLM-Compress`:

```text
off | on | lossless | standard | aggressive
```

The header may turn compression off or lower the operator's configured mode, but it cannot raise it. `on` uses the configured mode. Responses report the effective mode and estimated savings:

```text
X-FreeLLM-Compress: standard; saved~=1840
```

Savings use local BPE tokenization for mapped model families and a conservative fallback for others, so the header deliberately uses `~=`.

## Adaptive compression

When `autoTriggerEstTokens` is configured and an uncompressed request crosses that estimate, the pipeline may use aggressive engines even if the normal configured mode is lower. It stops once `targetTokens` is reached. An explicit request header still wins when it lowers the permitted mode.

## Fidelity and cache safety

The pipeline is fail-open. Every engine runs independently, and its output is discarded if it grows the request, throws an exception, or fails a fidelity gate. The gate requires:

> **Perf note (cf0c216):** The protected-span check now early-exits when a span is
> already known to be preserved, avoiding redundant work in the per-line hot path.

- all distinct numeric literals and diff hunks to survive;

- all distinct numeric literals and diff hunks to survive;
- every explicit constraint, security instruction, and error line to survive;
- at least 90% of JSON keys to survive;
- at least 95% of other protected spans to survive;
- tool-call and tool-result envelopes to remain valid.

Protected spans include code fences, URLs, file paths, stack traces, explicit constraints, error lines, key/value pairs, and structured tool metadata.

Repeated stable system prefixes are frozen after their third appearance. For requests with an `x-session-id` session key, the pipeline also records (original message hash -> compressed message) pairs in `compression_message_ledger`, keyed by session and resolved mode. The next request aligns its incoming uncompressed history by content hash and reuses the matching compressed prefix verbatim, freezing those slots so they are not rewritten again. Alignment by content hash (rather than slot position) keeps reused results attached to their original message even if an engine removed a message, and alignment stops at the first differing message. Anthropic `cache_control` prefixes are capped at lossless rewriting. Compression configuration is included in the response-cache fingerprint, so differently compressed requests cannot share a stale cache entry.

## Tool-output filters

Built-in filters understand common output from Git, package managers, test runners, builds, Docker, search tools, JSON, and stack traces. They can remove ANSI escape sequences, collapse repetitive sections, keep matched lines, and preserve useful head/tail context under character and line limits. Error output receives conservative treatment.

Additional JSON filter definitions can be loaded from:

- `~/.freellmapi/filters/*.json` for user-owned filters;
- `.freellmapi/filters.json` in the project, only when **Trust project filter files** is enabled.

Project filters are disabled by default because repositories may be untrusted.

## Tool-definition (schema) filtering

Long agent sessions can also pay a large, repeated cost for the **tool
definitions** (`tools` in the OpenAI chat body) rather than for tool output. When
a client such as Claude Code or Kimi Code ships dozens of tool schemas on every
turn, the definitions alone can dominate the prompt. The `toolschema` engine
addresses this by forwarding only the definitions plausibly relevant to the
current turn.

This engine is **off by default** (`engines.toolschema.enabled = false`) and runs
only in `standard` or `aggressive` mode. It never touches messages — it rewrites
the `tools` array — so it is documented separately from the message engines.

What it does:

- Skips requests with fewer than `minTools` definitions (default `12`) or whose
  serialized `tools` array is under `minChars` (default `24000`) — a small list is
  not worth the risk of a recovery round-trip.
- Ranks each tool deterministically against the trailing turns of the
  conversation (last user message plus recent assistant intent), by exact name
  match, keyword overlap with the tool name/description/parameter names, and a
  large bonus for any tool already invoked in the recent window.
- Keeps the top `maxTools` (default `24`) by score, **always preserving the
  client's original ordering** so the forwarded array stays a stable subsequence
  and provider cache prefixes remain valid.
- Declines (fail-open) when the filtered list would not be smaller, when the
  filter throws, or when the filter is disabled — the original list is forwarded
  unchanged.

### Fail-open recovery

Filtering the tools array is only safe because a model that can't find a tool it
needed can still be served correctly:

- **Non-streaming:** if the model calls a tool that was dropped, the gateway
  restores the client's full `tools` list and re-dispatches the same request
  **once**. This is a pre-write retry, so the client never sees the filtered
  attempt. The retry does not bench the model or key — the provider is healthy;
  the filtered view was simply insufficient.
- **Streaming:** the same check runs before SSE headers are committed, so an
  early dropped-tool call still triggers the full-tools retry. A dropped-tool
  call that arrives *after* the stream has committed is passed through unchanged
  — the client owns that tool's definition, so serving it is correct.

Statistics surface this in `stats.toolSchema` (`originalCount`, `keptCount`,
`applied`, `dropped`, `originalChars`, `keptChars`), and the `X-FreeLLM-Compress`
header reflects any resulting savings.

**Compatibility note.** Tool-schema filtering changes what the upstream model can
see, so it stays opt-in until a given client's behavior is confirmed. Clients
that **re-send the full `tools` array on every request** (Claude Code, Kimi Code,
and most OpenAI-compatible agents) work transparently: each request is filtered
independently, and the fail-open retry covers the rare dropped-tool call. Clients
that cache or reference server-side tool state, or that require a fixed tool set
across turns, should leave this engine off. Because the forwarded array is a
stable, deterministic subsequence, the provider prompt-cache prefix for the tools
block remains byte-stable across identical requests.

## Design boundaries

The built-in path is deterministic, synchronous, dependency-light, and provider-neutral. It does not call another model, use a learned token-pruning model, rewrite images, or emit opaque provider-specific compaction blocks. Those approaches can be useful when a compatible upstream provider or agent runtime owns the context state, but silently translating them across providers would weaken the fail-open and fidelity guarantees of this router.

## CCR archive and retrieval

When a lossy engine (`toolfilter`, `read-lifecycle`) removes at least **500 chars**
from a tool output, it archives the original text in the local SQLite
`compression_archive` table (24h TTL, 256KB cap) and appends a short reference
to the compressed output:

```text
[full output archived: ccr:<hash>]
```

A client configured with the gateway's `/mcp` surface can call the
`compression_retrieve` MCP tool with that `ccr:<hash>` reference to recover the
full original text. References expire with their row, after which retrieval
returns a clear error. The archive is per-instance (local SQLite) and never
transmitted to the upstream provider.

### read-lifecycle folding

The `read-lifecycle` engine collapses earlier `read` tool results for a path
that is read (or modified) again later:

- **Identical re-reads** (byte-identical, or equal after normalizing CRLF,
  trailing whitespace, and common 1-based line-number prefixes such as `12→` /
  `12:`) are replaced by a short pointer — `[identical to later read of
  "path" (tool_call_id=...)]` — that references the later read that keeps the
  full verbatim text. Because the identical full text still exists in the
  output, this never writes a `compression_archive` row.
- **Changed re-reads** keep the CCR archive path: the old text is stored via
  `ccr:<hash>`, and any unique protected facts that no longer exist in the
  retained context (error/constraint lines, diff hunks, JSON keys, and distinct
  numeric literals) are embedded in the placeholder so the fidelity gate still
  passes. If the unique facts cannot fit the preservation budget, the engine
  keeps the original message unchanged rather than dropping them.

## Live-zone incremental compression

`liveZoneOnly` (default `true`) keeps historical turns byte-identical so that
multi-turn requests preserve the upstream provider's prompt-cache prefix. When
enabled, lossy engines only rewrite messages at or after the live-zone boundary:

- the last `user` message (and everything after it), or
- the last message overall when no user turn exists.

Tool results produced by an assistant `tool_calls` turn that answers the last
user message fall inside the live zone automatically. The existing `prefixFreeze`
and `cacheControlPrefixLength` protections compose with `liveZoneOnly` — a
message is rewritten only if it passes all three checks.

## Token accounting

The compression pipeline, hard token budget, and routing estimates use local
tokenization by default. OpenAI-family model IDs map to the matching local BPE
encoding (`cl100k_base`, `o200k_base`, `o200k_harmony`, `gpt2`); other providers
use a conservative `chars / 4` local fallback. Anthropic
`/v1/messages/count_tokens` uses the same accounting after applying configured
compression. Tokenizers are synchronous and local; if tokenizer selection fails,
compression falls back and never blocks the request.

## Settings, preview, and statistics APIs

Authenticated admin clients can use:

- `GET /api/settings/compression` — read the effective configuration.
- `PUT /api/settings/compression` — update modes, engines, limits, and trust controls.
- `POST /api/compression/preview` — inspect compressed output and per-engine results without affecting live statistics.
- `GET /api/compression/stats` — read rolling aggregate and per-engine savings and fidelity-gate discards.
- `GET /api/compression/history` — read recent per-request compression stats (limit default 50) for dashboard troubleshooting.

MCP clients can read the same live aggregates with the `compression_stats` tool, and recover archived originals with `compression_retrieve`. Statistics contain counts, timings, and estimated savings only; request bodies are never retained.
