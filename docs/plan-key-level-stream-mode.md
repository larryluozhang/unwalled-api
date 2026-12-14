# 方案：把「整包请求」模式从平台级下沉到 key 级 — 对齐 Magpie 的 provider.StreamOff

分支：`che`；代际：che.49。

## 背景

che.48 实现了整包请求（`stream=whole`：向上游要一整包非流式响应，本地回放成 chunk 流），
但配置层级是「平台默认 `agentrouter_stream_mode` + 模型行 `models.stream_mode` pin」，
且解析函数里有硬编码白名单：

```ts
// server/src/lib/upstream-stream-mode.ts:25
const PLATFORMS_WITH_STREAM_MODE = new Set(['agentrouter']);
// server/src/lib/upstream-api.ts:39
if (platform !== 'agentrouter') return 'chat';
```

后果：任何非 agentrouter 平台（custom 的 tokenlab/ary、qiniu 的 plan/免费版、其他内置平台）
出现「流式空回复、非流式正常」时，网页上改不了，必须改源码。
这违背了「一个平台一套代码」的产品直觉。

## Magpie 怎么做的（实测源码，git clone yetone/magpie）

- `internal/provider/provider.go:502` — `StreamOff bool \`json:"streamOff"\``：**key（provider）行上的布尔字段**。
- `internal/provider/stream_off.go` — `TakesStreamOff() = TakesPassErrors()`：只要求「用户自加或预设厂商的 key 行」，
  **没有平台名分支**；`AsksWhole() = StreamOff && TakesStreamOff()`。
- `internal/gateway/stream_off.go` — 这个 key 的每条请求都整包要（`stream:false`，Gemini 走 `:generateContent`），
  用同一套 whole→events 回放；`wholeAsAsked()` 自动排除预设厂商、登录账号、插件 provider、DashScope、被上游拒绝整包的后端（`stream_refused.go`）。
- GUI：`internal/gui/providers.go` 的 provider 编辑器里一个布尔勾选。
- 结论：**纯数据驱动、平台无关**。

## 本方案

层级从「平台默认 + 模型 pin」改为「**key 行默认 + 模型 pin 覆盖**」：

| 层 | 存储 | 语义 |
| --- | --- | --- |
| key 行 | `api_keys.stream_mode` `'' \| 'ask' \| 'whole'` | 这条上游连接的默认。`''` 等价 `ask` |
| 模型行 | `models.stream_mode` `'' \| 'ask' \| 'whole'`（已有） | 仅对**走这个 key** 的该模型覆盖 key 行 |
| 平台 | `agentrouter_stream_mode` 设置 | **删除**。迁移时折算到 agentrouter 的 key 行 |

解析：`resolveStreamMode(platform, modelId, keyStreamMode)` = 模型 pin ?? key 行 ?? `'ask'`。
不再有平台白名单，不再有平台级阶梯。

## 为什么不是「纯 key 级」而保留模型 pin

Magpie 没有模型级。我们的真实场景是 AgentRouter 一个 key 名下 gemini-4-* 坏、gpt-6.x 好——
同一条 key 行无法用一个值区分。模型 pin 是**有可验证理由的更优增量**（AGENTS.md 逆向复刻原则第 2 条例外②），
且它已经存在、线上在用，删掉会回归。key 行是 Magpie 对齐的默认层，模型 pin 是叠加在上面的细粒度覆盖。

## 改动清单

### 1. 数据层

- 新迁移 `server/src/db/migrations/20261214_000001_key_stream_mode.ts`
  - `ALTER TABLE api_keys ADD COLUMN stream_mode TEXT NOT NULL DEFAULT ''`
  - 折算：读 `settings.agentrouter_stream_mode`，若为 `'whole'`，把 `platform='agentrouter'` 的 row 回填为 `'whole'`；否则保持 `''`。
  - 删除 `settings.agentrouter_stream_mode` 行。
  - `down()`：回填 settings（取 agentrouter key 行的众数/任一非空值），删列。
  - 注册到 `server/src/db/migrate/defaults.ts`。
- `models.stream_mode` 列与 `model_overrides` 记录保持不变。

### 2. 解析函数 `server/src/lib/upstream-stream-mode.ts`

- 删 `PLATFORMS_WITH_STREAM_MODE`、`platformStreamMode()`、`AGENTROUTER_STREAM_MODE_SETTING`。
- 新签名：`resolveStreamMode(platform, modelId, keyStreamMode: string | null | undefined): UpstreamStreamMode`
  - `pinnedStreamMode()` → 用；否则 `isUpstreamStreamMode(keyStreamMode)` → 用它；否则 `'ask'`。
- `supportsPerModelStreamMode()` 改为恒 `true`（所有平台都能 pin），或直接删除并让调用方不再判断。
- `pinnedStreamModeOf()` 去掉平台判断。

### 3. 运行时贯通（关键结构改动）

Provider 实例按平台注册（`server/src/providers/index.ts`），`streamChatCompletion()` 只拿 `apiKey` 字符串，拿不到 key 行。
照 `RouteResult.proxyUrl`（#590）的既有先例，把 key 行的 stream_mode 骑在路由上：

- `RouteResult` 增 `streamMode?: string`（`''`/`ask`/`whole`，`selectKeyForModel` 读行时顺带带出）。
- 四个 dispatch 面（proxy / responses / anthropic / inbound-chat）调用 `streamChatCompletion(...)` 时把它传入。
  传法：`CompletionOptions` 增可选 `keyStreamMode?: string`，或在 `QuotaObservationContext` 之外加独立参数——
  选择在 `CompletionOptions` 上加字段，因为它已经随调用一路透传，改动面最小。
- `openai-compat.ts:438` 改为 `resolveStreamMode(this.platform, modelId, options?.keyStreamMode) === 'whole'`。
- `providers/index.ts` 里 agentrouter 的注册分支保持不变（不再需要平台白名单）。

### 4. API

- `server/src/routes/settings.ts`：删 `GET/PUT /api/settings/stream-mode`（以及 import）。
- `server/src/routes/keys.ts`：`GET /` 返回每行 `streamMode`；`PATCH /:id` 接受 `streamMode: ''|'ask'|'whole'`。
- `server/src/routes/models.ts` + `fallback.ts`：模型页 pin 保留；`supportsPerModelStreamMode` 不再按平台过滤。

### 5. 前端

- 密钥编辑器（`client/src/components/keys/`）每条 key 加「上游流式：跟随请求 / 整包」下拉。
  放在 key 详情/编辑弹窗里，与已有「上游端点」等字段同排。
- `client/src/components/settings-dialog.tsx`：删掉平台级 stream-mode 设置项（它已失效）。
- `client/src/pages/ModelDetailPage.tsx`：pin 下拉对**所有平台**显示。
- i18n：新增 key（key 级下拉的标签/选项/提示），**`client/src/i18n/locales/` 整个目录**在 allowed_paths 内。
  先改 `en.json` / `zh-CN.json`，其余 58 个文件由 `check-i18n.mjs` 要求的 key 补齐（英文占位）。

### 6. 测试

- `server/src/__tests__/routes/stream-mode.test.ts`：改写。
  - 「其他平台固定 ask」的断言删掉，改为「任意平台 key 行 whole → 整包」。
  - 新增：key 行 whole + 模型 pin ask → 走流式；key 行 ask + 模型 pin whole → 整包；两者空 → 流式。
  - 新增迁移测试：settings=whole 折算到 agentrouter key 行、settings 行被删。
- `proxy-served-model.test.ts` 等受影响的既有测试同步。
- 全量：`cd server && npx tsc --noEmit -p . && npm test`；`cd client && npx tsc --noEmit && npm test`。

## 线上现状（迁移必须无损）

- `settings.agentrouter_stream_mode` 未设置（unset，等价 ask）。
- `models.stream_mode='whole'` 两行：agentrouter / gemini-4-carbon、gemini-4-neon。
- 迁移后：agentrouter key 行全部为 `''`（ask），两行模型 pin 原样保留 → **行为完全不变**。

## 版本与发布

- 构建参数 `FREEAPI_VERSION` 打 `1.3.16`（由主会话决定是否打 tag / 部署）。
- 双推：146 中央仓 + GitHub（GitHub 推送需 `-c http.proxy=socks5h://127.0.0.1:7890`）。

## 验证

1. 单测：上面 6 节全绿。
2. 迁移 dry-run：拷贝线上 DB 副本跑迁移，确认 `settings` 行删除、两行 pin 不变、请求行为不变。
3. 线上实测：agentrouter gemini-4-neon `stream:true` 仍正常；任取一条 custom key 临时置 whole 再恢复，确认生效。

## 落地记录

本段由合同 D（che.49 收尾）追加，记录实际改动落点、与方案的偏差、测试结果、迁移对线上数据的影响。方案正文未改写。

### 实际改动落点

- `server/src/routes/settings.ts`：删除 `GET/PUT /api/settings/stream-mode` 整块，以及
  `AGENTROUTER_STREAM_MODE_SETTING` / `platformStreamMode` 的 import。`/api/upstream-api` 保留不变。
  `grep -rn "AGENTROUTER_STREAM_MODE_SETTING\|platformStreamMode\|'stream-mode'" server/src` 已无命中（tests 除外）。
- `server/src/routes/keys.ts`：
  - `GET /` 每行新增 `streamMode`（驼峰，值 `row.stream_mode ?? ''`）。
  - `PATCH /:id` 的 `updateKeySchema` 新增可选 `streamMode`，枚举 `['', 'ask', 'whole']`，
    写入 `api_keys.stream_mode`，响应回带 `streamMode`；refine 消息同步加上该字段。
- `server/src/__tests__/routes/stream-mode.test.ts`：整文件改写（见「测试」）。
- 数据层/解析/运行时贯通（迁移、`resolveStreamMode`、`RouteResult.streamMode`、四个 dispatch 面透传、前端下拉与 i18n）
  由合同 A/B/C 已完成，本段未再改动。

### 与方案的偏差

- 无功能偏差。两处值得记录的细节：
  - 迁移 `down()` 取 agentrouter key 行「任一非空值」折算回 settings（而非严格众数）——实际实现与原方案措辞一致。
  - 方案第 6 节提到的「新增迁移测试」落在既有 `roundtrip.test.ts` 的迁移清单断言上。
- **收尾后由主会话补的两处维护型登记**（合同 D 曾把它们判为既有失败，复核后确认是本次改动引入）：
  - `server/src/__tests__/lib/module-purity.test.ts` — 把 `empty-content.ts`（che.42/43）与
    `whole-to-chunks.ts`（che.48/49）登记进 `PURE_MODULES`。两者确实是纯函数模块，守卫测试报的正是它们没被归类。
  - `server/src/__tests__/db/migrate/roundtrip.test.ts` — 迁移清单补上
    `20261211_000001_model_stream_mode.ts` 与 `20261214_000001_key_stream_mode.ts`。
  - 补后三文件（module-purity / roundtrip / stream-mode）32 条全绿。

### 测试结果（server 全量）

基线实测于 `f6ba234`（che.48，3212 条）：**16 失败**（非合同所述的「14 proxy/compression」；我的实测含
module-purity、roundtrip、agentrouter-platform-401、router-key-bandit 等非 proxy/compression 项）。
本次 `cd server && npx tsc --noEmit -p .` EXIT=0；`npm test` 全量 3222 条中 **16 失败**。

逐条比对（现 16 vs 基线 16，失败集合完全重合的 15 条 + 1 条 flaky 抖动）：

| 失败测试 | 基线 che.48 | 本次 che.49 | 性质 |
| --- | --- | --- | --- |
| proxy-restore ×2、proxy.test ×8、settings-proxy ×1 | 失败 | 失败 | 环境类既有失败（已用 `git stash` 对照确认：无本次改动同样失败） |
| module-purity（empty-content/whole-to-chunks 未入 PURE_MODULES） | 失败 | **通过** | 本次登记后修复 |
| roundtrip（迁移清单缺 stream-mode 迁移） | 失败 | **通过** | 本次补清单后修复 |
| agentrouter-platform 401（5s 超时） | 失败 | 失败 | 网络/超时类既有失败 |
| router-key-bandit「无数据时仍探索」 | 失败 | **通过** | flaky（本次孤立跑 5/5 通过） |
| fallback-loop-hedge「预算耗尽中止」 | 通过 | **失败** | flaky（本次孤立跑 5/5 通过） |

结论：**本次改动未引入任何新失败；并把两条由本代际引入的维护型失败修好了**（module-purity、roundtrip）。
stream-mode.test.ts（11 条）与 /api/keys 相关用例全绿。
两条抖动（router-key-bandit、fallback-loop-hedge）为负载敏感的时间/随机类测试，孤立运行均通过。

### 测试结果（client）

`cd client && npx tsc -b` EXIT=0（绕过既有 TS5101 baseUrl 弃用错误，未改根 tsconfig）；
`npm test` 26 文件 / 263 条全部通过。

### 迁移对线上数据的影响

线上现状（`settings.agentrouter_stream_mode` 未设置、两行模型 pin `whole`）在迁移 `20261214_000001_key_stream_mode` 后：
agentrouter key 行全部为 `''`（等价 ask），两行模型 pin 原样保留 → **请求行为完全不变**，无需手动干预。

### 版本

构建参数建议 `FREEAPI_VERSION=1.3.16`（是否打 tag / 部署由主会话决定）。
