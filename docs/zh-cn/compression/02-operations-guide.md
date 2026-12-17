[English](../../en/compression/02-operations-guide.md) · **简体中文**

# 上下文压缩操作手册（CCR + Live-zone）

> 适用版本：Unwalled API **1.3.20+**（当前线上 **1.3.22**，含 Dashboard Live-zone 开关与历史面板）  
> 最近更新：2026-12-16（北京时间）

## 1. 功能简介

本版本在原有压缩流水线之上补齐了三项能力，让 `standard` 模式可以安全用于日常编码会话：

1. **CCR 原文存档与恢复（Compress → Cache → Retrieve）**：有损引擎（`toolfilter`、`read-lifecycle`）删除工具输出前，会把原文存入网关本地 SQLite 表 `compression_archive`，并在压缩结果末尾附上 `[full output archived: ccr:<hash>]`。模型可通过 MCP 工具 `compression_retrieve` 取回完整原文。
2. **Live-zone 增量压缩（`liveZoneOnly`）**：默认开启。有损引擎只改写**最后一条 user 消息及其之后**的新增内容，历史轮次保持字节级不变，避免破坏上游模型的 Prompt Cache 前缀。
3. **请求级统计落库**：每次请求写入 `compression_request_stats` 表，可通过 `GET /api/compression/history` 查询每轮压缩字符数、存档次数和引擎丢弃原因。
4. **read-lifecycle 折叠**：重复读取被折叠 —— 相同内容重读折叠为指向后续完整副本的指针（不产生存档行），内容已变化的重读则保留独有关键事实并附 `ccr:` 引用以便恢复。

### 安全边界

- **超大输出不丢原文**：单条原文超过 **256 KB**（`ARCHIVE_MAX_CHARS`），或存档写入异常时，引擎**保留原文、不做有损删减**。
- **保真门兜底**：数字字面量、JSON key、diff hunk、错误/约束行及 `tool_call_id` 配对必须完整存活，否则丢弃该引擎结果。
- **read-lifecycle 保守策略**：当重读内容已变化时，旧版独有关键事实会被保留，原文经 `ccr:` 存档；若独有关键事实超出附加预算，则保留旧文本不折叠，绝不冒险触发保真门。
- **失败放行（Fail-open）**：任一引擎异常只跳过该引擎，不影响请求转发。
- **过期时间**：存档默认保留 **24 小时**（写入时自动清理过期记录）。请勿把存档当作长期记忆库（长期经验提炼请使用 MemOS）。

---

## 2. 快速启用与配置

### 2.1 检查网关版本与健康状态

```bash
curl -sS http://100.111.255.71:3001/api/ping
# 预期输出：{"status":"ok", ...}
```

在 146 上确认容器镜像版本：

```bash
ssh 146 'sudo -n docker ps --filter name=unwalledapi --format "{{.Image}} {{.Status}}"'
# 预期：ghcr.io/larryluozhang/unwalled-api:1.3.20 Up ... (healthy)
```

### 2.2 开启 MCP 服务（恢复原文的前提）

网关管理接口 `/api/settings/*` 使用 Dashboard 会话鉴权，客户端 API Key 无权直接调用 `PUT`。可在浏览器 Dashboard 登录后操作，或直接修改数据库：

```bash
ssh 146 'sudo -n sqlite3 /mnt/存储/docker/volumes/unwalledapi_unwalledapi-data/_data/unwalled.db \
  "UPDATE settings SET value='"'"'1'"'"' WHERE key='"'"'enable_mcp'"'"';"'
```

验证 MCP 工具列表中已包含 `compression_retrieve`：

```bash
export UNWALLED_KEY="<你的网关统一 API Key>"
curl -sS -X POST http://100.111.255.71:3001/mcp \
  -H "Authorization: Bearer $UNWALLED_KEY" \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | python3 -c "import sys,json; print([t['name'] for t in json.load(sys.stdin)['result']['tools']])"
```

### 2.3 设置压缩模式为 `standard`

当前推荐配置（已关闭 8 万词元自动激进压缩，开启 Live-zone）：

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

- `off` / `lossless`：只做空格清理、精确去重、JSON 表格化，完全不改写语义。
- `standard`：在无损基础上，对被取代的文件读取和冗长工具输出做有损压缩，但可通过 `ccr:<hash>` 恢复。
- `aggressive`：额外裁剪历史对话，**不建议开启**；也不要设置 `autoTriggerEstTokens`，否则上下文变长后会自动改写历史、破坏缓存并可能导致模型复读旧话。

---

## 3. 客户端接入（以 Kimi Code CLI 为例）

若希望模型在需要日志细节时自动调用 `compression_retrieve`，在用户级 `~/.kimi-code/mcp.json`（或项目级 `.kimi-code/mcp.json`）中添加：

```json
{
  "mcpServers": {
    "unwalled": {
      "url": "http://100.111.255.71:3001/mcp",
      "headers": {
        "Authorization": "Bearer <你的网关统一 API Key>"
      },
      "deferred": false
    }
  }
}
```

也可以用环境变量避免明文写 Key：设置 `bearerTokenEnvVar: "UNWALLED_KEY"` 并在启动 CLI 前 `export UNWALLED_KEY=...`。

在 Kimi Code 中执行 `/mcp` 确认 `unwalled` 已连接；修改配置后如未自动生效，执行 `/reload` 或新开一个会话。Claude Code 可通过 `claude mcp add --transport http unwalled http://100.111.255.71:3001/mcp --header "Authorization: Bearer <KEY>"` 接入。

---

## 4. 日常观测与排障

### 4.1 查看单轮压缩历史

```bash
curl -sS -H "Authorization: Bearer $UNWALLED_KEY" \
  "http://100.111.255.71:3001/api/compression/history?limit=20"
```

重点字段：`mode`、`original_chars`、`compressed_chars`、`archived_count`、`archived_chars`、`discard_reasons`、`session_key`。

### 4.2 查看响应头

上游响应会携带 `X-FreeLLM-Compress`，例如：

```text
X-FreeLLM-Compress: standard; saved~=1233; archived=1
```

`archived=N` 表示本轮有 N 条工具输出在删减前完成了原文存档。

### 4.3 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 日志很长但 `archived_count=0` | 该内容在 Live-zone 边界之前（历史消息不改写）；或删减字符数不足 500；或原文超过 256 KB 触发保护；或 `toolfilter` 规则未命中特征（默认 `fallback` 规则只做轻量清理）。 |
| 调用 `compression_retrieve` 提示 expired / not found | 存档已超过 24 小时被清理，或网关数据库已重建。 |
| Dashboard 保存压缩设置后行为异常 | 请确认未在「高级」页误填「超过预估词元数时自动触发」阈值。 |
| 容器重启后迁移失败 | 查看 `sudo docker logs unwalledapi-unwalledapi-1`，确认数据卷路径与磁盘空间。 |

---

## 5. 回滚方法

若升级后出现异常，在 146 上回滚镜像即可（新增的两张表不影响旧版本运行）：

```bash
ssh 146 'sed -i "s|unwalled-api:1.3.20|unwalled-api:1.3.19|" /home/larry/unwalledapi/docker-compose.yml && cd /home/larry/unwalledapi && sudo -n docker compose up -d'
```
