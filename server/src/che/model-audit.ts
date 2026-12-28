/**
 * che/model-audit — 模型审计器 v3（che.4）
 *
 * 相对 v2 新增：
 *  - 配额补全：che/quota-facts.json 静态事实（人工核实过）+ AMD 用量 API 尝试，
 *    经 model_overrides（目录模型，合并写）/ 直写 models 表（custom 模型）落库
 *  - speed_rank 实测：按本轮探测延迟对 ok 模型重排名次（2026-12-28 起直写
 *    models.speed_rank，目录与 custom 一视同仁；不再写 overrides.speedRank，
 *    避免钉死观测回写 #619）
 *  - quirk 告警：连续两轮 error_other/probe_error/timeout 的模型标记 quirk_suspect 报人工
 *  - 修正：override 写入改为读-合并-写（不再覆盖用户已有选择）
 *
 * 运行：node server/dist/che/model-audit.js（一次性容器，凭证只在内存解密）
 * 环境：CHE_AUDIT_GATEWAY / CHE_AUDIT_WRITE(默认1) / CHE_AUDIT_PLATFORMS / CHE_AUDIT_MODELS
 */
import { getDb, getUnifiedApiKey, initDb } from '../db/index.js';
import { isAuditEnabled, isPlatformAuditEnabled, PAID_MIXED_PLATFORMS } from './audit-settings.js';
import { defaultModelsUrlFor, discoveryExclusionReason, modelsAuthToken } from '../providers/index.js';
import { PRICE_GATED_PLATFORMS, candidatePaidVerdict } from './audit-candidate-gate.js';
import { customModelSeed } from '../services/custom-model-seed.js';
import { applyModelOverrides, upsertModelOverrides, type ModelOverridePatch } from '../services/model-state.js';
import { decrypt } from '../lib/crypto.js';
import { AUDIT_PLATFORM_HEADER } from '../lib/header-value.js';
import { readFileSync } from 'node:fs';

const GATEWAY = process.env.CHE_AUDIT_GATEWAY ?? 'http://127.0.0.1:3001';
const WRITE = (process.env.CHE_AUDIT_WRITE ?? '1') !== '0';
const PROBE_TIMEOUT_MS = 25_000;
// che.41: rank 的合法域。scoring.ts 的 intelligenceComposite 用
// tier*1000 - sqrt(rank)*31 让「档位严格压过 rank」，前提是 rank ≤ 1000
// （sqrt(1000)*31 ≈ 980 < 1000）。写 1000 以上会打破档位优先级，而且
// PATCH /api/models/:id 的 Zod 校验是 1..1000，超限行在详情页永远保存不了。
const RANK_MIN = 1;
const RANK_MAX = 1000;
// che.17: 思考型模型（Kimi-K3/DeepSeek-R1/Gemini thinking）在低 max_tokens 下
// （续：GLM-5.3-Flash 128 仍空、256 成，阈值定 256）
// 推理烧光预算返回 empty_completion（sail Kimi-K3 实测 ≤64 空、128 成）。
// 对非思考模型这只是上限不增成本。
const PROBE_MAX_TOKENS = 256;
const DISCOVERY_TIMEOUT_MS = 15_000;

type QuotaFacts = Record<string, { rpm_limit?: number; rpd_limit?: number; tpm_limit?: number; tpd_limit?: number; monthly_token_budget?: string }>;
const DEFAULT_QUOTA_FACTS: QuotaFacts = {
  groq: { rpm_limit: 30, rpd_limit: 1000, tpm_limit: 8000, tpd_limit: 200000, monthly_token_budget: 'free · 30 RPM / 1K req/day / 8K TPM / 200K tok/day（2026-09-11 控制台限额页实测）' },
  modelscope: { monthly_token_budget: 'free · 2000 req/day account-wide（账号级共享池）' },
  radeon: { rpm_limit: 30, monthly_token_budget: 'free shared · $10/day 成本额度 + 30 RPM（北京时间 0 点重置，官方文档）' },
  mistral: { monthly_token_budget: 'free experiment tier · 共享动态限流（429 属常态，勿判死）' },
  zhipu: { monthly_token_budget: 'free flash tier · 全站拥塞型 429 常见（错峰恢复）' },
};
// 运维可在数据卷放 /app/server/data/che/quota-facts.json 覆盖默认值（免重建镜像）
let QUOTA_FACTS = DEFAULT_QUOTA_FACTS;
try {
  QUOTA_FACTS = { ...DEFAULT_QUOTA_FACTS, ...JSON.parse(readFileSync('/app/server/data/che/quota-facts.json', 'utf8')) as QuotaFacts };
} catch { /* 无覆盖文件，用默认 */ }

type Category =
  | 'ok' | 'congested' | 'cooldown' | 'hard_dead' | 'flaky' | 'timeout' | 'error_other'
  | 'new_candidate' | 'missing_upstream' | 'discovery_failed'
  | 'eligible_ok' | 'eligible_congested' | 'paid_only' | 'not_callable' | 'probe_timeout' | 'probe_error'
  | 'registered' | 'disabled_override' | 'skipped' | 'quarantined'
  | 'platform_depleted'
  | 'quota_applied' | 'speed_ranked' | 'quirk_suspect' | 'quota_api' | 'quota_api_failed';

// che.29: 付费混售平台——新发现模型进"候补区"（enabled=0、不进链、不探测），
// 防 2026-10-07 siliconflow-cn 审计探测付费模型烧钱事故复发。
// 定性路径：名称规则（Pro/ 前缀=付费，直接跳过）→ 人工/账单金标准 → 手动启用。
/** 名称规则秒判付费的模型名模式（命中即不探测不注册） */
const PAID_NAME_PATTERN = /^Pro\//i;

/**
 * 发现端点（/models）解析：key 行自带的 base_url → 运行时供应商注册表
 * （providers/index.ts defaultModelsUrlFor：OpenAI 兼容平台自动取
 * `<baseUrl>/models`，google/cloudflare 特判，custom/sail 排除）。
 * 以前这里是手维护的 DEFAULT_MODELS_URL 局部表，没登记的平台每个审计轮都
 * 「无端点，跳过」（nvidia/agnes/openrouter/routeway/sealion…）。
 */
function discoveryModelsUrl(platform: string, keyBaseUrl: string | null, apiKey: string): string | null {
  const rowUrl = keyBaseUrl && keyBaseUrl !== 'default' ? keyBaseUrl.trim().replace(/\/+$/, '') : '';
  if (rowUrl) return rowUrl.endsWith('/models') ? rowUrl : `${rowUrl}/models`;
  return defaultModelsUrlFor(platform, apiKey) ?? null;
}

type ModelKind = 'chat' | 'embedding' | 'rerank' | 'transcription' | 'tts' | 'ocr' | 'image' | 'video' | 'moderation' | 'realtime';

/** 按模型名粗判类型（决定探测端点与注册去向） */
function kindOf(modelId: string): ModelKind {
  const t = modelId.toLowerCase();
  // che.29: rerank 必须先于 bge- 判定（bge-reranker-v2-m3 含 bge- 会被误判 embedding）
  if (/rerank/.test(t)) return 'rerank';
  // che.21: bge/gte/e5/jina 等向量模型名不含 embed——.cn 审计把 BAAI/bge-* 误判 chat 报 not_callable
  if (/embed|bge-|gte-|e5-|jina|text-embedding/.test(t)) return 'embedding';
  // che.29: XingChenASR/SenseVoice 等国产 ASR 命名
  if (/whisper|transcribe|(^|[^a-z])asr([^a-z]|$)|sensevoice/.test(t)) return 'transcription';
  if (/voxtral.*tts|orpheus|(^|[^a-z])tts([^a-z]|$)/.test(t)) return 'tts';
  if (/voxtral/.test(t)) return 'transcription';
  if (/ocr/.test(t)) return 'ocr';
  if (/moderation|prompt-guard|safeguard|guard-/.test(t)) return 'moderation';
  if (/realtime/.test(t)) return 'realtime';
  // che.29: 视频生成模型单列（seedance 等任务制 API 与 image 不同）
  if (/seedance|video|veo|sora|kling|hailuo/.test(t)) return 'video';
  if (/image|flux|diffusion|dall-e|seedream|imagen|kolors|sdxl|stable-diffusion/.test(t)) return 'image';
  return 'chat';
}

/** 上游已实现的 embeddings/audio 适配器平台（以目录现存 embedding_models/media_models 平台为准） */
const EMBEDDING_ADAPTERS = new Set(['google', 'nvidia', 'sealion', 'cloudflare', 'openrouter', 'huggingface', 'siliconflow', 'siliconflow-cn', 'mistral']);
const MEDIA_ADAPTERS = new Set(['cloudflare', 'google', 'groq', 'siliconflow-cn', 'mistral', 'volcengine']);
// che.32: 网关 rerank 适配器平台（services/rerank.ts callProvider 认识的）
const RERANK_ADAPTERS = new Set(['siliconflow', 'siliconflow-cn', 'jina', 'cohere', 'custom']);

/** 0.5 秒 16kHz 静音 WAV（转写探测用，几乎零成本） */
function tinyWav(): Buffer {
  const sampleRate = 16000;
  const dataSize = Math.floor(sampleRate * 0.5) * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataSize, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(dataSize, 40);
  return buf;
}

/** 配额事实 → overrides 补丁键名（对齐上游 ModelOverridePatch 的 camelCase） */
const FACT_TO_PATCH: Record<string, string> = {
  rpm_limit: 'rpmLimit', rpd_limit: 'rpdLimit', tpm_limit: 'tpmLimit', tpd_limit: 'tpdLimit',
  monthly_token_budget: 'monthlyTokenBudget',
};

function classifyProbe(status: number, body: string, platform?: string): Category {
  const t = body.toLowerCase();
  if (status === 200) return 'ok';
  // che.9（9/18 HF 烧穿事故）：
  // ① 平台级额度耗尽 ≠ 模型死亡——HF $0.10/月烧穿时 attempt trail 的
  //    out_of_credits 曾把模型误摘（Qwen3-8B/14B）。此类信号单独归类，
  //    平台当天整体停探（见主循环），永不摘死。
  // che.16：耗尽信号必须归属本平台——模型多路由时 attempt trail 会带其他平台
  // 的错误（sail 探测曾被同行 siliconflow 的 out_of_credits 误判 sail 耗尽，
  // 10 个模型被连带停探）。trail 形如 "platform/model keyN: error"，逐段匹配。
  const depleted = /out_of_credits|depleted.*credits?|insufficient (balance|credits?)|payment required|402/;
  if (depleted.test(t)) {
    if (!platform) return 'platform_depleted';
    // 段间分隔是 "; "（"sail/x key1: err1; siliconflow/y key2: err2"），
    // 按段切开后只看本平台的 leg 是否耗尽——glM-5.3 曾再被 siliconflow 段误判
    const ownLeg = new RegExp(`${platform.toLowerCase()}/`);
    const legs = t.split(/;\s*/);
    const ownDepleted = legs.some(l => ownLeg.test(l) && depleted.test(l));
    if (ownDepleted) return 'platform_depleted';
  }
  // ② attempt trail 里的硬死信号优先于顶层 "all models exhausted" 包装——
  //    volcengine qwen3-8b 上游 404 未开通曾被外层文案盖成 cooldown 而漏摘。
  if (/no provider supported|blocked at the project level|no longer available|not found or removed|does not exist|http 404| 404/.test(t)) return 'hard_dead';
  if (/all models exhausted|on cooldown|soonest (cooldown )?reset/.test(t)) return 'cooldown';
  if (/429|rate.?limit|too many requests|访问量过大/.test(t)) return 'congested';
  if (/empty completion/.test(t)) return 'flaky';
  if (/timeout|aborted|timed out/.test(t)) return 'timeout';
  return 'error_other';
}

function classifyCandidate(status: number, body: string): Category {
  if (status === 200) return 'eligible_ok';
  // che.8 加固（9/18 假注册事故）：先用权威错误码判死刑，再看拥塞信号。
  // 旧实现把 429 正则放在 not-found 之前，且对"整段 body（含 request id 十六进制串）"
  // 做正则，曾把两条 volcengine NotFound 误判为 eligible_congested 并注册进库。
  // 1) JSON error.code 是权威信号，优先于一切正则
  let code = '';
  try {
    const j = JSON.parse(body) as { error?: { code?: string }; code?: string };
    code = (j.error?.code ?? j.code ?? '').toLowerCase();
  } catch { /* 非 JSON，走正则 */ }
  if (/notfound|not_found|notopen|doesnotexist|invalidendpoint|invalidparameter|invalidmodel/.test(code)) return 'not_callable';
  if (/payment|balance|insufficient|quotaexceeded|arrears|欠费/.test(code)) return 'paid_only';
  if (/ratelimit|throttl|toomanyrequests/.test(code)) return 'eligible_congested';
  // 2) 正则前剥掉 request id / trace id 十六进制串，杜绝 "429" 之类的假命中
  const t = body.toLowerCase().replace(/(request[_ ]?id|trace[_ ]?id)[:：]?\s*[0-9a-f-]{16,}/g, '');
  if (/no provider supported|blocked|not ?found|404|does not exist|has not activated|model not open|permission|forbidden|403/.test(t)) return 'not_callable';
  if (/payment|insufficient|balance|quota exceeded|credits?|402|充值|欠费/.test(t)) return 'paid_only';
  if (/429|rate.?limit|too many requests|访问量过大/.test(t)) return 'eligible_congested';
  if (/timeout|aborted|timed out/.test(t)) return 'probe_timeout';
  return 'probe_error';
}

async function probeViaGateway(unifiedKey: string, modelId: string, platform?: string) {
  const start = Date.now();
  try {
    // 2026-12-28（付费 key 串烧事故）：不带平台钉，网关解析裸 model_id 时会在
    // 所有平台间挑行——同名模型落在付费 custom key 上，探测就烧钱（实测
    // z-ai/glm-5.3-flash 探测两次都落在 custom key 47）。AUDIT_PLATFORM_HEADER
    // 把候选过滤到被审计平台；网关侧只对带此头的请求生效，普通客户端零变化。
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${unifiedKey}`,
    };
    if (platform) headers[AUDIT_PLATFORM_HEADER] = platform;
    const res = await fetch(`${GATEWAY}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'ping' }], max_tokens: PROBE_MAX_TOKENS }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await res.text();
    return { category: classifyProbe(res.status, text, platform), detail: text.slice(0, 300), latencyMs: Date.now() - start };
  } catch (err) {
    return { category: 'timeout' as Category, detail: String(err).slice(0, 200), latencyMs: Date.now() - start };
  }
}

async function probeEmbedding(embedUrl: string, apiKey: string, modelId: string) {
  const start = Date.now();
  try {
    const res = await fetch(embedUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: modelId, input: 'ping' }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await res.text();
    let dims = 0;
    if (res.ok) {
      try {
        const d = JSON.parse(text) as { data?: Array<{ embedding?: number[] }> };
        dims = d.data?.[0]?.embedding?.length ?? 0;
      } catch { /* 维度解析失败不致命 */ }
    }
    return { category: res.ok ? ('eligible_ok' as Category) : classifyCandidate(res.status, text), detail: text.slice(0, 200), latencyMs: Date.now() - start, dimensions: dims };
  } catch (err) {
    return { category: 'probe_timeout' as Category, detail: String(err).slice(0, 150), latencyMs: Date.now() - start, dimensions: 0 };
  }
}

// che.32: rerank 探测（SF/Jina 形态 POST {rerankUrl}，一条 query+两条文档）
// che.32: rerank 探测（SF/Jina 形态 /v1/rerank，首个结果有相关分即活）
async function probeRerank(rerankUrl: string, apiKey: string, modelId: string) {
  const start = Date.now();
  try {
    const res = await fetch(rerankUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: modelId, query: 'ping', documents: ['pong'], top_n: 1 }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await res.text();
    let n = 0;
    if (res.ok) {
      try {
        const d = JSON.parse(text) as { results?: Array<{ relevance_score?: number }> };
        n = d.results?.length ?? 0;
      } catch { /* 解析失败不致命 */ }
    }
    return { category: res.ok ? ('eligible_ok' as Category) : classifyCandidate(res.status, text), detail: text.slice(0, 200), latencyMs: Date.now() - start, results: n };
  } catch (err) {
    return { category: 'probe_timeout' as Category, detail: String(err).slice(0, 150), latencyMs: Date.now() - start, results: 0 };
  }
}

async function probeTranscription(asrUrl: string, apiKey: string, modelId: string) {
  const start = Date.now();
  try {
    const form = new FormData();
    form.append('model', modelId);
    form.append('file', new Blob([tinyWav()], { type: 'audio/wav' }), 'ping.wav');
    const res = await fetch(asrUrl, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}` },
      body: form,
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await res.text();
    return { category: res.ok ? ('eligible_ok' as Category) : classifyCandidate(res.status, text), detail: text.slice(0, 200), latencyMs: Date.now() - start };
  } catch (err) {
    return { category: 'probe_timeout' as Category, detail: String(err).slice(0, 150), latencyMs: Date.now() - start };
  }
}

async function probeCandidateDirect(chatUrl: string, apiKey: string, modelId: string) {
  const start = Date.now();
  try {
    const res = await fetch(chatUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({ model: modelId, messages: [{ role: 'user', content: 'ping' }], max_tokens: PROBE_MAX_TOKENS }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    const text = await res.text();
    return { category: classifyCandidate(res.status, text), detail: text.slice(0, 200), latencyMs: Date.now() - start };
  } catch (err) {
    return { category: 'probe_timeout' as Category, detail: String(err).slice(0, 150), latencyMs: Date.now() - start };
  }
}

// che.29: SF 系 /models 默认只回 chat 目录，向量/重排/图像/音频须显式参数分次抓取
// （bge 系向量当年漏发现的根因）。/v1/models?type=&sub_type= 已实测支持。
const SUB_TYPE_DISCOVERY: Record<string, string[]> = {
  siliconflow: ['type=text&sub_type=chat', 'type=text&sub_type=embedding', 'type=text&sub_type=reranker', 'type=image', 'type=audio'],
  'siliconflow-cn': ['type=text&sub_type=chat', 'type=text&sub_type=embedding', 'type=text&sub_type=reranker', 'type=image', 'type=audio'],
};

async function listRemoteModels(platform: string, baseUrl: string | null, apiKey: string): Promise<Array<{ id: string; raw?: Record<string, unknown> }> | null> {
  const url = discoveryModelsUrl(platform, baseUrl, apiKey);
  if (!url) return null;
  const headers: Record<string, string> = {};
  if (platform !== 'google') headers.Authorization = `Bearer ${modelsAuthToken(platform, apiKey)}`;

  const fetchIds = async (finalUrl: string): Promise<Array<{ id: string; raw?: Record<string, unknown> }>> => {
    const res = await fetch(finalUrl, { headers, signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = (await res.json()) as { data?: Array<{ id?: string }>; models?: Array<{ name?: string }> };
    if (Array.isArray(data.data)) return data.data.map((m) => ({ id: m.id ?? '', raw: m as Record<string, unknown> })).filter((x) => Boolean(x.id));
    if (Array.isArray(data.models)) return data.models.map((m) => ({ id: (m.name ?? '').replace(/^models\//, '') })).filter((x) => Boolean(x.id));
    return [];
  };

  const subTypes = SUB_TYPE_DISCOVERY[platform];
  if (subTypes) {
    const all = new Map<string, { id: string; raw?: Record<string, unknown> }>();
    for (const q of subTypes) {
      try {
        for (const m of await fetchIds(`${url}?${q}`)) all.set(m.id, m);
      } catch (err) {
        console.log(`  (discovery) ${platform} sub_type 抓取失败 [${q}]: ${String(err).slice(0, 80)}`);
      }
    }
    return [...all.values()];
  }

  const finalUrl = platform === 'google' ? `${url}?key=${apiKey}` : url;
  return fetchIds(finalUrl);
}

type Db = ReturnType<typeof getDb>;

/** 审计写 override 的唯一出口：写 model_overrides 并立刻应用到 models 表。
 *
 *  2026-12-22 修复（modelscope 名册漂移事故）：旧实现自己手写
 *  INSERT INTO model_overrides，从不应用。路由查询是
 *  `JOIN models m ... AND m.enabled = 1`（services/router.ts:1238），所以
 *  hard_dead 的自动摘除毫无效果——被判死的模型照样被选中，每次 400
 *  "has no provider supported"；已下架项以 enabled=1 留在链上。
 *  catalog-sync 的写路径（catalog-sync.ts:447/561）一直是写 override 后
 *  紧跟 applyModelOverrides，审计漏了这一步。 */
function mergeOverride(db: Db, platform: string, modelId: string, patch: Record<string, unknown>): void {
  upsertModelOverrides(db, platform, modelId, patch as ModelOverridePatch);
  applyModelOverrides(db, platform, modelId);
}

async function main(): Promise<void> {
  const db = initDb(undefined, { ensureDir: false });
  if (!isAuditEnabled()) {
    console.log('CHE_AUDIT_DISABLED: scheduled audit skipped by dashboard setting');
    return;
  }
  db.prepare(`CREATE TABLE IF NOT EXISTS che_model_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_at TEXT NOT NULL,
    platform TEXT NOT NULL,
    model_id TEXT NOT NULL,
    category TEXT NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    latency_ms INTEGER
  )`).run();
  const runAt = new Date().toISOString();
  const ins = db.prepare('INSERT INTO che_model_audit (run_at, platform, model_id, category, detail, latency_ms) VALUES (?, ?, ?, ?, ?, ?)');
  const record = (platform: string, modelId: string, category: Category, detail = '', latencyMs: number | null = null) =>
    ins.run(runAt, platform, modelId, category, detail, latencyMs);

  const unified = getUnifiedApiKey();
  const platformFilter = (process.env.CHE_AUDIT_PLATFORMS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const modelFilter = (process.env.CHE_AUDIT_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean);

  const keys = db
    .prepare("SELECT id, platform, encrypted_key, iv, auth_tag, base_url FROM api_keys WHERE enabled = 1 ORDER BY platform")
    .all() as Array<{ id: number; platform: string; encrypted_key: string; iv: string; auth_tag: string; base_url: string | null }>;
  const platforms = [...new Set(keys.map((k) => k.platform))]
    .filter(isPlatformAuditEnabled)
    .filter((p) => platformFilter.length === 0 || platformFilter.includes(p));

  const summary: Record<string, number> = {};
  const bump = (c: Category) => { summary[c] = (summary[c] ?? 0) + 1; };
  let changes = 0;
  const okLatencies: Array<{ platform: string; modelId: string; latencyMs: number }> = [];

  /** che.41: 新登记模型的种子——用 #488 定下的目录中位数，而不是「全局
   *  MAX+1」。MAX+1 让 rank 单调膨胀到数千，既撞破 RANK_MAX 上限，也让
   *  所有自动登记的模型在 intelligence 轴上恒排末位（"unknown" 被当成
   *  "worst"）。库无数据时 customModelSeed 自带 Medium/50/50 兜底。
   *
   *  每轮只取一次快照：种子是"插入时刻的目录中游"，不需要每行重算。 */
  const seed = customModelSeed(db);
  const seedRank = (v: number) => Math.min(RANK_MAX, Math.max(RANK_MIN, Math.round(v)));

  for (const platform of platforms) {
    const keyRow = keys.find((k) => k.platform === platform)!;
    const apiKey = decrypt(keyRow.encrypted_key, keyRow.iv, keyRow.auth_tag);
    const enabledModels = (
      db.prepare('SELECT model_id FROM models WHERE platform = ? AND enabled = 1 ORDER BY intelligence_rank').all(platform) as Array<{ model_id: string }>
    ).map((r) => r.model_id).filter((m) => modelFilter.length === 0 || modelFilter.includes(m));

    console.log(`\n=== ${platform}: ${enabledModels.length} 个启用模型 ===`);
    let depleted = false; // che.9: 平台级额度耗尽→当天剩余探测全跳过（保护残余额度）
    for (const modelId of enabledModels) {
      if (depleted) {
        record(platform, modelId, 'skipped', '平台额度耗尽，当天停探');
        bump('skipped');
        continue;
      }
      if (kindOf(modelId) !== 'chat') {
        console.log(`  [skipped] ${modelId} — 非 chat 类型(${kindOf(modelId)})，不属本表探测范围`);
        record(platform, modelId, 'skipped', `非 chat 类型(${kindOf(modelId)})`);
        bump('skipped');
        continue;
      }
      const r = await probeViaGateway(unified, modelId, platform);
      record(platform, modelId, r.category, r.detail, r.latencyMs);
      bump(r.category);
      if (r.category === 'platform_depleted') {
        depleted = true;
        const logId = (db.prepare('SELECT COALESCE(MAX(id),0)+1 AS v FROM server_logs').get() as { v: number }).v;
        db.prepare("INSERT INTO server_logs (id, level, source, provider, model, event, request_id, message, created_at_ms) VALUES (?, 'warn', 'che-audit', ?, NULL, 'platform_depleted', NULL, ?, ?)")
          .run(logId, platform, `[che-audit] ${platform} 平台级额度耗尽（${r.detail.slice(0, 80)}），当天停止该平台后续探测`, Date.now());
        if (WRITE) changes++;
        console.log(`  [platform_depleted] ${platform} 额度耗尽，剩余模型今日停探`);
        continue;
      }
      if (r.category === 'ok') okLatencies.push({ platform, modelId, latencyMs: r.latencyMs });
      console.log(`  [${r.category}] ${modelId}${r.category === 'ok' ? '' : ' — ' + r.detail.split('\n')[0].slice(0, 110)}`);
      if (WRITE && r.category === 'hard_dead') {
        mergeOverride(db, platform, modelId, { enabled: false });
        record(platform, modelId, 'disabled_override', 'model_overrides enabled=false');
        bump('disabled_override');
        changes++;
      }
    }

    // /models diff + 候选二级探测（che.9: 耗尽的平台连发现也跳过，别白烧）
    if (depleted) { console.log(`  (discovery) ${platform}: 额度耗尽，候选探测一并跳过`); continue; }
    try {
      const modelsUrl = discoveryModelsUrl(platform, keyRow.base_url, apiKey);
      if (!modelsUrl) {
        const reason = discoveryExclusionReason(platform);
        console.log(`  (discovery) ${platform}: 无端点，跳过${reason ? `（${reason}）` : ''}`);
        continue;
      }
      const probeKey = modelsAuthToken(platform, apiKey);
      const remote = await listRemoteModels(platform, keyRow.base_url, apiKey);
      if (remote === null) continue;
      const local = new Set((db.prepare('SELECT model_id FROM models WHERE platform = ?').all(platform) as Array<{ model_id: string }>).map((r) => r.model_id));
      const remoteSet = new Set(remote.map((m) => m.id));
      const candidates = remote.filter((m) => !local.has(m.id));
      for (const m of enabledModels) {
        if (!remoteSet.has(m)) { record(platform, m, 'missing_upstream', '目录启用但上游列表无'); bump('missing_upstream'); console.log(`  [missing_upstream] ${m}`); }
      }
      if (candidates.length) console.log(`  (discovery) ${candidates.length} 个候选，按类型分流探测…`);
      // che.29: 混售平台新注册模型一律进候补区（enabled=0、不进链），定性免费后人工启用
      const quarantine = PAID_MIXED_PLATFORMS.has(platform);
      // che.29: google 走 OpenAI 兼容子路径（/v1beta/openai/*），候选探测不再恒跳过
      const chatUrl = platform === 'google'
        ? 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions'
        : modelsUrl.replace(/\/models$/, '/chat/completions');
      const embedUrl = platform === 'google'
        ? 'https://generativelanguage.googleapis.com/v1beta/openai/embeddings'
        : modelsUrl.replace(/\/models$/, '/embeddings');
      const asrUrl = modelsUrl.replace(/\/models$/, '/audio/transcriptions');
      // che.32: rerank 探测端点（SF/Jina 形态；google 无 rerank 不走这里）
      const rerankUrl = modelsUrl.replace(/\/models$/, '/rerank');
      for (const m of candidates) {
        const id = m.id;
        record(platform, id, 'new_candidate', '');
        bump('new_candidate');
        const kind = kindOf(id);
        // 发版前付费风险：/models 带可靠价格字段的平台（openrouter/routeway 等），
        // 先按远端价格判免费/付费。付费模型绝不探测（探测即扣真实余额），只记
        // paid_only。免费模型（双 0 或 :free）才继续探测。见 audit-candidate-gate.ts。
        if (PRICE_GATED_PLATFORMS.has(platform)) {
          const verdict = candidatePaidVerdict(platform, m.raw ?? {});
          if (verdict.paid) {
            record(platform, id, 'paid_only', `价格判付费：${verdict.reason}`);
            bump('paid_only');
            console.log(`    [paid_only] ${id} — ${verdict.reason}`);
            continue;
          }
        }
        // che.29: 混售平台付费名规则——Pro/ 前缀直接判付费，不探测不注册（探测即烧钱）
        if (PAID_MIXED_PLATFORMS.has(platform) && PAID_NAME_PATTERN.test(id)) {
          record(platform, id, 'paid_only', 'Pro/ 前缀付费模型，名称规则判付费（候补区不探测）');
          bump('paid_only');
          console.log(`    [paid_only] ${id} — 名称规则判付费，跳过`);
          continue;
        }
        if (kind !== 'chat' && kind !== 'embedding' && kind !== 'transcription' && kind !== 'rerank') {
          record(platform, id, 'skipped', `非 chat 类型(${kind})，v5 暂不探测`);
          bump('skipped');
          console.log(`    [skipped] ${id} (${kind})`);
          continue;
        }
        const r = kind === 'embedding'
          ? await probeEmbedding(embedUrl, probeKey, id)
          : kind === 'rerank'
            ? await probeRerank(rerankUrl, probeKey, id)
            : kind === 'transcription'
              ? await probeTranscription(asrUrl, probeKey, id)
              : await probeCandidateDirect(chatUrl, probeKey, id);
        record(platform, id, r.category, r.detail, r.latencyMs);
        bump(r.category);
        const eligible = r.category === 'eligible_ok' || r.category === 'eligible_congested';
        console.log(`    [${r.category}] ${id} (${kind})${eligible ? ' ← 可注册' : ''}`);
        if (WRITE && eligible) {
          if (kind === 'rerank') {
            if (!RERANK_ADAPTERS.has(platform)) {
              record(platform, id, 'skipped', `上游无 ${platform} 的 rerank 适配器，不注册`);
              bump('skipped');
              console.log(`    [skipped] ${id} — 上游无 rerank 适配器`);
              continue;
            }
            const prio = (db.prepare('SELECT COALESCE(MAX(priority),0)+1 AS v FROM rerank_models WHERE family = ?').get(id) as { v: number }).v;
            const res = db.prepare(`INSERT OR IGNORE INTO rerank_models (family, platform, model_id, display_name, priority, enabled, quota_label, key_id)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(id, platform, id, `${id} (${platform}, che-audit)`, prio,
                quarantine ? 0 : 1,
                quarantine ? 'che-audit quarantine 待定性' : 'che-audit discovered',
                keyRow.id);
            if (res.changes > 0) {
              record(platform, id, quarantine ? 'quarantined' : 'registered', `rerank_models id=${res.lastInsertRowid}${quarantine ? '（候补区）' : ''}`);
              bump(quarantine ? 'quarantined' : 'registered');
              changes++;
            }
            continue;
          }
          if (kind === 'embedding') {
            if (!EMBEDDING_ADAPTERS.has(platform)) {
              record(platform, id, 'skipped', `上游无 ${platform} 的 embeddings 适配器，不注册`);
              bump('skipped');
              console.log(`    [skipped] ${id} — 上游无 embeddings 适配器`);
              continue;
            }
            const prio = (db.prepare('SELECT COALESCE(MAX(priority),0)+1 AS v FROM embedding_models').get() as { v: number }).v;
            const dims = 'dimensions' in r && typeof r.dimensions === 'number' ? r.dimensions : 0;
            const res = db.prepare(`INSERT OR IGNORE INTO embedding_models (family, platform, model_id, display_name, dimensions, max_input_tokens, priority, enabled, quota_label, key_id)
              VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`)
              .run(id, platform, id, `${id} (${platform}, che-audit)`, dims || 1024, prio,
                quarantine ? 0 : 1,
                quarantine ? 'che-audit quarantine 待定性' : 'che-audit discovered',
                keyRow.id);
            if (res.changes > 0) {
              record(platform, id, quarantine ? 'quarantined' : 'registered', `embedding_models id=${res.lastInsertRowid} dims=${dims}${quarantine ? '（候补区）' : ''}`);
              bump(quarantine ? 'quarantined' : 'registered');
              changes++;
            }
            continue;
          }
          if (kind === 'transcription') {
            if (!MEDIA_ADAPTERS.has(platform)) {
              record(platform, id, 'skipped', `上游无 ${platform} 的 audio 适配器，不注册`);
              bump('skipped');
              console.log(`    [skipped] ${id} — 上游无 audio 适配器`);
              continue;
            }
            const prio = (db.prepare('SELECT COALESCE(MAX(priority),0)+1 AS v FROM media_models').get() as { v: number }).v;
            const res = db.prepare(`INSERT OR IGNORE INTO media_models (platform, model_id, display_name, modality, priority, enabled, quota_label, key_id)
              VALUES (?, ?, ?, 'transcription', ?, ?, ?, ?)`)
              .run(platform, id, `${id} (${platform}, che-audit)`, prio,
                quarantine ? 0 : 1,
                quarantine ? 'che-audit quarantine 待定性' : 'che-audit discovered',
                keyRow.id);
            if (res.changes > 0) {
              record(platform, id, quarantine ? 'quarantined' : 'registered', `media_models id=${res.lastInsertRowid} modality=transcription${quarantine ? '（候补区）' : ''}`);
              bump(quarantine ? 'quarantined' : 'registered');
              changes++;
            }
            continue;
          }
          // che.41: 种子取目录中位数（#488），并夹在 [RANK_MIN, RANK_MAX] 内。
          // size_label 也必须带上——空串会被 tierValue() 判 0，让模型在
          // intelligence 轴恒低于所有真实档位（比 rank 越界更隐蔽）。
          const ir = seedRank(seed.intelligenceRank);
          const sr = seedRank(seed.speedRank);
          const res = db.prepare(`INSERT OR IGNORE INTO models (platform, model_id, display_name, intelligence_rank, speed_rank,
            monthly_token_budget, context_window, enabled, supports_vision, key_id, supports_tools,
            paid_input_per_m, paid_output_per_m, size_label, source, endpoint_scope)
            VALUES (?, ?, ?, ?, ?, ?, 131072, ?, 0, ?, 0, 0, 0, ?, 'custom', '')`)
            .run(platform, id, `${id} (${platform}, che-audit)`, ir, sr,
              quarantine ? 'che-audit quarantine 待定性' : 'che-audit discovered (unverified quota)',
              quarantine ? 0 : 1, keyRow.id, seed.sizeLabel);
          if (res.changes > 0) {
            if (!quarantine) {
              const prio = (db.prepare('SELECT COALESCE(MAX(priority),0)+1 AS v FROM fallback_config').get() as { v: number }).v;
              db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 1)').run(res.lastInsertRowid, prio);
            }
            record(platform, id, quarantine ? 'quarantined' : 'registered',
              `models id=${res.lastInsertRowid}${quarantine ? '（候补区：不进链不探测，定性后人工启用）' : ''}`);
            bump(quarantine ? 'quarantined' : 'registered');
            changes++;
          }
        }
      }

      // AMD 用量 API（尽力而为）
      if (platform === 'radeon') {
        try {
          const r = await fetch('https://developer.amd.com.cn/radeon/api/profile/model-usage?include_recent=false', {
            headers: { Authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10_000),
          });
          const text = await r.text();
          if (r.ok) { record(platform, '-', 'quota_api', text.slice(0, 400)); bump('quota_api'); console.log(`  [quota_api] ${text.slice(0, 120)}`); }
          else { record(platform, '-', 'quota_api_failed', `HTTP ${r.status}`); bump('quota_api_failed'); }
        } catch (e) { record(platform, '-', 'quota_api_failed', String(e).slice(0, 120)); bump('quota_api_failed'); }
      }
    } catch (err) {
      record(platform, '-', 'discovery_failed', String(err).slice(0, 200));
      bump('discovery_failed');
      console.log(`  [discovery_failed] ${String(err).slice(0, 120)}`);
    }
  }

  // ── ② speed_rank 实测重排 ──
  if (WRITE && okLatencies.length > 0) {
    console.log('\n=== speed_rank 实测重排 ===');
    okLatencies.sort((a, b) => a.latencyMs - b.latencyMs);
    // 2026-12-28：实测排名直写 models.speed_rank，目录与 custom 模型一视同仁。
    // 旧实现经 mergeOverride 写 model_overrides.speedRank，两个恶果：
    // ① router 的观测回写（writeObservedSpeedRanks，#619）对带 speedRank
    //    覆盖键的模型整只跳过，一轮审计就把几乎全目录钉死，回写形同虚设；
    // ② 生产里 custom 模型 source='user'（不是 'custom'），isCustom 判不中，
    //    platform='custom' 的行也被盖了覆盖键。
    // 用户在仪表盘手改速度仍走 override 路径、优先级更高；观测回写也只对
    // 无覆盖键的模型生效，三者互不打架。历史脏键由迁移
    // 20261228_000001_strip_audit_speed_rank 清除。
    const setRank = db.prepare('UPDATE models SET speed_rank = ? WHERE platform = ? AND model_id = ?');
    let rank = 1;
    for (const m of okLatencies) {
      setRank.run(rank, m.platform, m.modelId);
      record(m.platform, m.modelId, 'speed_ranked', `rank=${rank} @ ${m.latencyMs}ms`);
      bump('speed_ranked');
      rank++;
    }
    changes += okLatencies.length;
    console.log(`  重排 ${okLatencies.length} 个模型（按实测延迟，1=最快）`);
  }

  // ── ① 配额事实落库 ──
  if (WRITE) {
    console.log('\n=== 配额事实落库 ===');
    for (const [platform, facts] of Object.entries(QUOTA_FACTS)) {
      if (!platforms.includes(platform)) continue;
      const patch: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(facts)) patch[FACT_TO_PATCH[k]] = v;
      const rows = db.prepare('SELECT model_id, source FROM models WHERE platform = ? AND enabled = 1').all(platform) as Array<{ model_id: string; source: string }>;
      for (const row of rows) {
        if (row.source === 'custom') {
          db.prepare('UPDATE models SET rpm_limit = COALESCE(?, rpm_limit), rpd_limit = COALESCE(?, rpd_limit), tpm_limit = COALESCE(?, tpm_limit), tpd_limit = COALESCE(?, tpd_limit), monthly_token_budget = ? WHERE platform = ? AND model_id = ?')
            .run(facts.rpm_limit ?? null, facts.rpd_limit ?? null, facts.tpm_limit ?? null, facts.tpd_limit ?? null, facts.monthly_token_budget ?? '', platform, row.model_id);
        } else {
          mergeOverride(db, platform, row.model_id, patch);
        }
        record(platform, row.model_id, 'quota_applied', JSON.stringify(patch).slice(0, 150));
        bump('quota_applied');
        changes++;
      }
      console.log(`  ${platform}: ${rows.length} 个模型应用配额事实`);
    }
  }

  // ── ③ quirk 嫌疑告警（连续两轮 400 类错误）──
  {
    const prevRun = (db.prepare('SELECT MAX(run_at) AS v FROM che_model_audit WHERE run_at < ?').get(runAt) as { v: string | null }).v;
    if (prevRun) {
      const suspects = (db.prepare(`SELECT cur.platform, cur.model_id, cur.category c1, prev.category c2
        FROM che_model_audit cur JOIN che_model_audit prev
          ON prev.run_at = ? AND prev.platform = cur.platform AND prev.model_id = cur.model_id
        WHERE cur.run_at = ? AND cur.category IN ('error_other','probe_error','timeout')
          AND prev.category IN ('error_other','probe_error','timeout')`).all(prevRun, runAt) as Array<{ platform: string; model_id: string; c1: string; c2: string }>)
        .filter((s) => kindOf(s.model_id) === 'chat');
      if (suspects.length) {
        console.log('\n=== ⚠️ quirk 嫌疑（连续两轮异常，报人工检视，不自动处置）===');
        for (const s of suspects) {
          record(s.platform, s.model_id, 'quirk_suspect', `连续两轮: ${s.c2} → ${s.c1}`);
          bump('quirk_suspect');
          console.log(`  ${s.platform}/${s.model_id}: ${s.c2} → ${s.c1}`);
          // 同步进 server_logs —— 仪表盘「日志」页可见（warn 级，只报不扰）
          const logId = (db.prepare('SELECT COALESCE(MAX(id),0)+1 AS v FROM server_logs').get() as { v: number }).v;
          db.prepare("INSERT INTO server_logs (id, level, source, provider, model, event, request_id, message, created_at_ms) VALUES (?, 'warn', 'che-audit', ?, ?, 'quirk_suspect', NULL, ?, ?)")
            .run(logId, s.platform, s.model_id, `[che-audit] quirk 嫌疑：连续两轮探测异常（${s.c2} → ${s.c1}），请人工检视，未自动处置`, Date.now());
          changes++;
        }
      }
    }
  }

  console.log('\n===== 汇总 =====');
  for (const [c, n] of Object.entries(summary).sort((a, b) => b[1] - a[1])) console.log(`  ${c}: ${n}`);
  console.log(`CHANGES_WRITTEN: ${changes}`);
  console.log(`报告已写入 che_model_audit (run_at=${runAt}, write=${WRITE})`);
}

await main();
