**English** · [简体中文](../../zh-cn/compression/02-operations-guide.md)

# Context Compression Operations Guide (CCR + Live-zone)

> Applies to Unwalled API **1.3.20+** (currently **1.3.22**, including the Dashboard Live-zone toggle and history panel).  
> Last updated: 2026-12-16 (Asia/Shanghai).

## 1. Overview

Release 1.3.20 makes `standard` mode safe for day-to-day coding sessions by adding three capabilities:

1. **CCR original-text archive and retrieval (Compress → Cache → Retrieve)**: Before lossy engines (`toolfilter`, `read-lifecycle`) remove tool output, the original text is stored in the local SQLite table `compression_archive` and replaced with `[full output archived: ccr:<hash>]`. Agents can retrieve the full text through the `compression_retrieve` MCP tool.
2. **Live-zone incremental compression (`liveZoneOnly`)**: Enabled by default. Lossy engines only rewrite messages at or after the last `user` message, keeping historical turns byte-identical so upstream prompt-cache prefixes remain valid.
3. **Per-request statistics**: Each request is recorded in `compression_request_stats` and exposed via `GET /api/compression/history`.
4. **read-lifecycle folding**: Repeated reads are collapsed — identical re-reads become a pointer to the later full copy (no archive row), while changed reads keep their unique facts and a `ccr:` reference for recovery.

### Safety guarantees

- **Oversized-output protection**: Content larger than **256 KB** (`ARCHIVE_MAX_CHARS`), or any content whose archive write fails, is left unchanged rather than irreversibly truncated.
- **Fidelity gate**: Numeric literals, JSON keys, diff hunks, error/constraint lines, and `tool_call_id` pairings must survive; otherwise the engine's output is discarded.
- **read-lifecycle conservatism**: When a re-read's content changed, the old version's unique facts are preserved and the original is archived (`ccr:`); if they cannot fit the budget the engine keeps the old text unchanged instead of risking the fidelity gate.
- **Fail-open**: An exception in one engine skips that engine without blocking the request.
- **Retention**: Archive rows expire after **24 hours** (pruned on write). Long-term knowledge belongs in MemOS, not this short-lived cache.

---

## 2. Setup and configuration

### 2.1 Verify gateway health and version

```bash
curl -sS http://100.111.255.71:3001/api/ping
ssh 146 'sudo -n docker ps --filter name=unwalledapi --format "{{.Image}} {{.Status}}"'
# Expected image: ghcr.io/larryluozhang/unwalled-api:1.3.20 (healthy)
```

### 2.2 Enable the MCP server (required for retrieval)

The admin routes under `/api/settings/*` require a Dashboard session (the unified client API key is rejected). Either toggle MCP in the Dashboard or update SQLite directly:

```bash
ssh 146 'sudo -n sqlite3 /mnt/存储/docker/volumes/unwalledapi_unwalledapi-data/_data/unwalled.db \
  "UPDATE settings SET value='"'"'1'"'"' WHERE key='"'"'enable_mcp'"'"';"'
```

Verify `compression_retrieve` is listed:

```bash
export UNWALLED_KEY="<your-unified-api-key>"
curl -sS -X POST http://100.111.255.71:3001/mcp \
  -H "Authorization: Bearer $UNWALLED_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 -c "import sys,json; print([t['name'] for t in json.load(sys.stdin)['result']['tools']])"
```

### 2.3 Select `standard` mode

Recommended configuration (no aggressive auto-trigger, Live-zone enabled):

```json
{
  "mode": "standard",
  "engines": {
    "dedup": { "enabled": true, "minBlockChars": 80, "minBlockLines": 3 },
    "lite": { "enabled": true },
    "read-lifecycle": { "enabled": true },
    "toolfilter": { "enabled": true, "intensity": "standard", "maxLinesPerResult": 120, "maxCharsPerResult": 12000 },
    "jsoncompact": { "enabled": true, "minRows": 8 }
  },
  "trustProjectFilters": false,
  "prefixFreeze": true,
  "liveZoneOnly": true
}
```

Avoid `aggressive` mode and leave `autoTriggerEstTokens` unset: rewriting older history breaks cache prefixes and can cause models to repeat stale answers.

---

## 3. Client setup (Kimi Code CLI)

Add the gateway MCP endpoint to `~/.kimi-code/mcp.json` (user-level) or `.kimi-code/mcp.json` (project-level):

```json
{
  "mcpServers": {
    "unwalled": {
      "url": "http://100.111.255.71:3001/mcp",
      "headers": {
        "Authorization": "Bearer <your-unified-api-key>"
      },
      "deferred": false
    }
  }
}
```

Alternatively, use `"bearerTokenEnvVar": "UNWALLED_KEY"` with the environment variable exported before launching the CLI. Run `/mcp` in Kimi Code to verify the connection (`/reload` if needed).

---

## 4. Observability and troubleshooting

- **Per-request history**: `GET /api/compression/history?limit=20` with `Authorization: Bearer $UNWALLED_KEY`.
- **Response header**: `X-FreeLLM-Compress: standard; saved~=1233; archived=1`.
- **`archived_count=0` despite long logs**: The message sits before the live-zone boundary, removed fewer than 500 chars, exceeded the 256 KB cap, or matched no specific `toolfilter` rule (the `fallback` rule only strips ANSI and collapses runs).
- **Expired retrieval**: Archive entries are deleted after 24 hours.

## 5. Rollback

```bash
ssh 146 'sed -i "s|unwalled-api:1.3.20|unwalled-api:1.3.19|" /home/larry/unwalledapi/docker-compose.yml && cd /home/larry/unwalledapi && sudo -n docker compose up -d'
```
