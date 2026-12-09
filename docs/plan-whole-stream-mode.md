# 方案：上游「整包请求」模式（stream=whole）— 对齐 Magpie stream_off

> 计划单正文。执行者：146 codex。仓库：`~/git-repos/unwalled-api`（146 上的 origin），分支 `che`。

## 1. 问题

部分中转（relay）类上游的 **流式接口坏了**：`POST /v1/chat/completions` 带 `stream:true` 时返回 `200 + text/event-stream`，但 body 只有一个 `data: [DONE]`（14 字节），零内容 chunk；而同一请求 `stream:false` 正常。

当前幸存的实例：AgentRouter 的 `gemini-4-neon` / `gemini-4-carbon`（两个 key 44/45 都如此，换端点 `/v1/responses` 也一样坏；小请求、大请求、带/不带 tools 全部复现）。

现网后果：Kimi Code CLI / Codex 这类**只发流式**的 agent 客户端，只要路由到这类模型就必然被判 `empty completion`（`server/src/lib/inbound-chat.ts:488`、`server/src/routes/responses.ts:1069`），白等 11–32 秒后失败转移，并把该 model+key 计入连续空回复熔断。

## 2. 社区现成方案（照抄对象）

`yetone/magpie`（★47k，聚合订阅套餐的 LLM 网关）已有系统性做法，文件 `internal/gateway/stream_off.go` 的注释记载了与本问题**同构**的用户案例（某个 relay 的 Gemini `streamGenerateContent` 挂住不返回）。

它的做法（按 provider 可配置，不针对任何模型名）：

1. provider 级配置 `stream=on|off`（`internal/cli/providers_cli.go:1646`），缺省 `on`。
2. 设为 `off` 后，**向上游请求整包**：去掉 `stream:true`、去掉 `stream_options`（Gemini 改 `generateContent`）。
3. 上游整包 2xx → 本地用 `wholeAsStream` 把整包结果**按客户端要的 SSE 形状回放**，客户端无感。
4. 上游若回 400 "Stream must be set to true"（只能流式的后端），自动改回流式重试，并记住该后端只能流式（`stream_refused.go`）。

本方案的差异：我们的 provider 层（`BaseProvider.streamChatCompletion`）**已经**把一次非流式结果归一化成 `ChatCompletionResponse`，且调用方（`inbound-chat.ts` / `responses.ts` / `proxy.ts`）已经吃 chunk 生成器，所以只需把「整包 → chunk 流」写成一个新生成器，接入点单一。

## 3. 设计

### 3.1 配置粒度

**平台级设置**，与已有的 `agentrouter_upstream_api`（che.46）并列，不按模型。

- setting key：`agentrouter_stream_mode`
- 取值：`ask`（缺省，照旧发流式）| `whole`（整包请求 + 本地回放流）
- env 覆盖：`CHE_AGENTROUTER_STREAM_MODE`
- 当值不是 `whole` 时，行为与现在**逐字节一致**（零回归）。

### 3.2 代码落点

**新建 `server/src/lib/upstream-stream-mode.ts`**，形态照抄 `server/src/lib/upstream-api.ts`：

```ts
export type UpstreamStreamMode = 'ask' | 'whole';
export const AGENTROUTER_STREAM_MODE_SETTING = 'agentrouter_stream_mode';
export function platformStreamMode(platform: string): UpstreamStreamMode;
//   setting → env → 'ask'；非 agentrouter 一律 'ask'
export function supportsWholeStreamMode(platform: string): boolean;  // 仅 agentrouter
```

**新建 `server/src/lib/whole-to-chunks.ts`**：把一次 `ChatCompletionResponse` 转成 `ChatCompletionChunk` 序列。

```ts
export function* wholeToChunks(data: ChatCompletionResponse, modelId: string): Generator<ChatCompletionChunk>
```

顺序（参照 OpenAI 流式语义，且保证下游 `inbound-chat` / `responses` 能识别）：

1. `delta: { role: 'assistant' }`，`finish_reason: null`
2. 若有 `message.reasoning_content` → `delta: { reasoning_content }`
3. 若有 `message.content` → `delta: { content }`
4. 每个 `tool_call` → `delta: { tool_calls: [{ index: i, ...call }] }`（带 `finish_reason: null`）
5. 终帧 `delta: {}`，`finish_reason: choices[0].finish_reason ?? 'stop'`
6. 若原结果带 `usage`，追加一帧 `choices: []` + `usage`（与上游 `stream_options.include_usage` 的形态一致）

`id` 用原结果的 `id`，`created` 沿用，`model` 用 `modelId`。

**改 `server/src/providers/openai-compat.ts` 的 `streamChatCompletion`（:421）**：

在 `routesThroughResponses` 分支**之前**插入：

```ts
if (platformStreamMode(this.platform) === 'whole') {
  const data = await this.chatCompletion(apiKey, messages, modelId, options, quotaContext);
  yield* wholeToChunks(data, modelId);
  return;
}
```

- 注意这里调用的是同一个实例的 `chatCompletion`，它内部已处理绕行 responses 端点、messages 清洗、`normalizeChoices`、`_routed_via`，且已有超时/配额观测埋点，不要另写一份 fetch。
- `whole` 模式下不要传 `stream_options` 给上游 —— `chatCompletion` 本来就不发 `stream_options`（它只在 stream 分支发），天然满足。

### 3.3 失败转移语义（需明确验证）

`whole` 模式下若上游整包请求失败，`chatCompletion` 抛 `providerHttpError`，由 `streamChatCompletion` 的调用方（`fallback-loop`）按常规失败分类处理 —— 与流式路径的失败分类保持一致即可，不需要新逻辑。

**如果上游反过来拒绝整包请求**（"Stream must be set to true" 一类 400），本阶段**不做** Magpie 那样的自动改道（那需要记住「该后端只能流式」的状态机）。改为：在错误信息里明确提示 `platform stream mode is 'whole' but this upstream refused the whole request; set agentrouter_stream_mode back to 'ask'`，并在 README/设置页 hint 里写明。理由：AgentRouter 实测接受整包（含 `stream_options`），先不引入额外状态机，保持最小改动。

### 3.4 API 与前端

**`server/src/routes/settings.ts`**，与 `/api/settings/upstream-api` 并列：

- `GET /api/settings/stream-mode` → `{ agentrouter: 'ask'|'whole' }`
- `PUT /api/settings/stream-mode`，body `{ agentrouter: 'ask'|'whole' }`

**前端 `client/src/components/settings-dialog.tsx`**：在已有的 `UpstreamApiRows` 组件下方，加一个同形态的 select（`settings.streamModeHeading` / `settings.streamModeHint` / `settings.streamModeAsk` / `settings.streamModeWhole`）。

**不回显问题**：本次改动不改 `/api/fallback` 的字段集，模型详情页不涉及；若将来要把 stream mode 展示到模型页，再按 che.46 修好的方式补字段。

### 3.5 i18n

新增 key 必须补全 **全部 60 个 locale**，否则 `client/scripts/check-i18n.mjs` 会红。

## 4. 验收

必须全部通过（在 `~/git-repos/unwalled-api` 内）：

```bash
cd server && npx tsc --noEmit -p . && npx vitest run src/__tests__/lib/whole-to-chunks.test.ts src/__tests__/routes/stream-mode.test.ts src/__tests__/routes/model-upstream-api.test.ts src/__tests__/routes/fallback.test.ts
cd ../client && npx tsc -p tsconfig.app.json --noEmit --ignoreDeprecations 6.0 && npx vitest run && node scripts/check-i18n.mjs
```

新增测试要点：

- `whole-to-chunks`: 纯文本、纯 tool_calls、文本+tool_calls+reasoning、带 usage / 不带 usage、`finish_reason: 'length'` 透传；**终帧必须带 finish_reason**、**tool_calls 必须递增 index**。
- `stream-mode`: 缺省 `ask`；`whole` 时 `streamChatCompletion` 只发一次非流式请求（mock fetch 断言 `stream` 不在 body 里或为 false），且产出 chunk 序列首帧 role、末帧 finish_reason；非 agentrouter 平台设 `whole` 无效（固定 `ask`）；GET/PUT 往返。

已知与本任务无关的基线红（不要修，也不要因此判失败）：`lib/proxy*.test.ts`、`lib/module-purity.test.ts`（`empty-content.ts` 未分类）。

## 5. 交付

1. 只在 `che` 分支提交，commit message 用 `feat(providers): whole-request stream mode for relays whose SSE is broken (che.48)`。
2. 版本：本仓无 VERSION/CHANGELOG 文件，版本靠构建参数 `FREEAPI_VERSION`；发版时打 `1.3.14`（不要求执行者构建/部署，由主会话决定）。
3. 不修改 `data/*.db`、`.encryption-key`、任何密钥；提交前 `git status --porcelain` 须干净。
4. 不部署 146 容器，不 restart 服务（由主会话统一发版）。
