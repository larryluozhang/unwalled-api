/**
 * che/audit-candidate-gate — 审计候选的付费拦截（发版前付费风险修复）
 *
 * 发现端点放开后，/models 会列出平台上大部分「按量扣费」的模型（openrouter
 * 496 个里只有 18 个免费）。候选直连探测会发真实 max_tokens=256 的 chat 请求，
 * 在付费模型上就是真实扣余额，所以必须在探测之前按远端数据把非免费模型拦下，
 * 只 record 一个 paid_only 类别。
 *
 * 每个平台的 /models 定价形状不同（以下均按 2026-12 实际 GET 返回核对）：
 *  - openrouter:  `pricing.prompt/completion` 为「每 token 美元」字符串；双 0
 *                 （或 id 以 `:free` 结尾）才是免费，-1 为不可用/未知（非免费）。
 *  - routeway:    `pricing.input.price_per_million_t` / `output.price_per_million_t`；
 *                 `:free` 后缀的条目双 0。
 *  - electronhub: 所有模型都有 `pricing`（`type: per_million_tokens` 带 input/output，
 *                 `per_request`/`per_image`/`per_minute`/`routed` 无 token 价），只有
 *                 id 以 `:free` 结尾的才是免费（其 pricing 为 per_request coefficient 1）。
 *  - xkiro:       `pricing.input/output` 每百万 token 美元；免费模型双 0（`access_tier`
 *                 为 free/premium/paid，但 ID 的 `:free` 后缀 + 双 0 才可靠）。
 *  - navy:        `premium: true` 的模型 pricing 为 null（付费）；免费模型 pricing
 *                 prompt/completion 双 0 或按请求计价（request 价为正也仍可能扣）。
 *  - llm7:        `tier: pro` + `pricing.input/output` 正值 + `usage_based_only`。
 *  - aion:        `pricing.prompt/completion` 每 token 美元字符串，全为正值。
 *  - requesty:    `input_price`/`output_price` 每 token 美元；有 4 个双 0 免费。
 *  - opencode:    `cost.text.input.price` / `cost.text.output.price`；10 个为 0。
 *  - bazaarlink:  `pricing.prompt/completion` 每 token 美元；9 个双 0（含 auto:free）。
 *  - nara:        `input_idr_per_1m`/`output_idr_per_1m`（印尼盾）；13 个双 0（多为生成类）。
 *  - kilo:        `isFree` 布尔；`pricing.prompt/completion` 为 -1 表示按量。
 *  - huggingface: `providers[].is_free` 全 false（路由器按量计费，$0.10/mo 额度）；
 *                 /models 数据无法分辨免费，整平台不靠此数据放行。
 *
 * 对「按量付费且 /models 无法安全分辨」的平台（huggingface/github/agnes 等），
 * 处置在 audit-settings.ts 的 PAID_MIXED_PLATFORMS（默认关闭 + 候补区）或
 * providers/index.ts 的 DISCOVERY_EXCLUSIONS。
 */

export type CandidatePaidVerdict = { paid: false } | { paid: true; reason: string };

function toNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

/** 双值都必须是 0 才算免费；负值（openrouter 的 -1 = 不可用/未知路由）不算免费。 */
function bothZero(a: unknown, b: unknown): boolean {
  return toNumber(a) === 0 && toNumber(b) === 0;
}

/**
 * 从 `/models` 原始返回里取一个模型条目的付费判定。只在「该平台 /models 有
 * 可靠价格字段」时调用（见 PRICE_GATED_PLATFORMS）。返回 paid=true 时，调用方
 * 不探测、不注册，只 record `paid_only`。
 *
 * 安全默认：识别不出定价 → 视为付费（宁可漏一个免费模型，也不烧一次付费探测）。
 */
export function candidatePaidVerdict(platform: string, rawModel: Record<string, unknown>): CandidatePaidVerdict {
  const id = typeof rawModel.id === 'string' ? rawModel.id : '';
  switch (platform) {
    case 'openrouter': {
      if (id.endsWith(':free')) return { paid: false };
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.prompt, p.completion)) return { paid: false };
      return { paid: true, reason: `pricing prompt=${String(p.prompt ?? '?')} completion=${String(p.completion ?? '?')}` };
    }
    case 'routeway': {
      if (id.endsWith(':free')) return { paid: false };
      const p = (rawModel.pricing ?? {}) as { input?: { price_per_million_t?: unknown }; output?: { price_per_million_t?: unknown } };
      if (bothZero(p.input?.price_per_million_t, p.output?.price_per_million_t)) return { paid: false };
      return { paid: true, reason: 'pricing input/output 非 0' };
    }
    case 'electronhub': {
      if (id.endsWith(':free')) return { paid: false };
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.input, p.output)) return { paid: false };
      return { paid: true, reason: `pricing type=${String(p.type ?? '?')}` };
    }
    case 'xkiro': {
      if (id.endsWith(':free')) return { paid: false };
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.input, p.output)) return { paid: false };
      return { paid: true, reason: `pricing input=${String(p.input ?? '?')} output=${String(p.output ?? '?')}` };
    }
    case 'navy': {
      if (rawModel.premium === true) return { paid: true, reason: 'premium=true（pricing=null）' };
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.prompt, p.completion)) return { paid: false };
      return { paid: true, reason: `pricing prompt=${String(p.prompt ?? '?')} completion=${String(p.completion ?? '?')}` };
    }
    case 'llm7': {
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.input, p.output)) return { paid: false };
      return { paid: true, reason: `tier=${String(rawModel.tier ?? '?')} input=${String(p.input ?? '?')} output=${String(p.output ?? '?')}` };
    }
    case 'aion': {
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.prompt, p.completion)) return { paid: false };
      return { paid: true, reason: `pricing prompt=${String(p.prompt ?? '?')} completion=${String(p.completion ?? '?')}` };
    }
    case 'requesty': {
      if (bothZero(rawModel.input_price, rawModel.output_price)) return { paid: false };
      return { paid: true, reason: `input_price=${String(rawModel.input_price ?? '?')} output_price=${String(rawModel.output_price ?? '?')}` };
    }
    case 'opencode': {
      const c = (rawModel.cost ?? {}) as { text?: { input?: { price?: unknown }; output?: { price?: unknown } } };
      if (bothZero(c.text?.input?.price, c.text?.output?.price)) return { paid: false };
      return { paid: true, reason: `cost input=${String(c.text?.input?.price ?? '?')} output=${String(c.text?.output?.price ?? '?')}` };
    }
    case 'bazaarlink': {
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.prompt, p.completion)) return { paid: false };
      return { paid: true, reason: `pricing prompt=${String(p.prompt ?? '?')} completion=${String(p.completion ?? '?')}` };
    }
    case 'nara': {
      if (bothZero(rawModel.input_idr_per_1m, rawModel.output_idr_per_1m)) return { paid: false };
      return { paid: true, reason: `input_idr_per_1m=${String(rawModel.input_idr_per_1m ?? '?')} output_idr_per_1m=${String(rawModel.output_idr_per_1m ?? '?')}` };
    }
    case 'kilo': {
      if (rawModel.isFree === true) return { paid: false };
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.prompt, p.completion)) return { paid: false };
      return { paid: true, reason: `isFree=${String(rawModel.isFree ?? '?')}` };
    }
    case 'pollinations': {
      // gen.pollinations.ai /v1/models 的 paid_only 布尔（340/537 为付费）。
      if (rawModel.paid_only === true) return { paid: true, reason: 'paid_only=true' };
      return { paid: false };
    }
    case 'ovh': {
      // oai.endpoints.kepler.ai.cloud.ovh.net /v1/models pricing.prompt/completion
      // 每 token 美元（11/33 全 0 = 匿名免费档）。
      const p = (rawModel.pricing ?? {}) as Record<string, unknown>;
      if (bothZero(p.prompt, p.completion)) return { paid: false };
      return { paid: true, reason: `pricing prompt=${String(p.prompt ?? '?')} completion=${String(p.completion ?? '?')}` };
    }
    default:
      // 未登记到定价拦截的平台：查不到定价字段就不拦（由 PAID_MIXED_PLATFORMS /
      // DISCOVERY_EXCLUSIONS 兜底），仅对上面有可靠 /models 定价形状的平台生效。
      return { paid: false };
  }
}

/**
 * 该平台的 /models 返回带可靠价格字段、可用于候选付费过滤。
 * 未列入的平台走现有逻辑（PAID_MIXED_PLATFORMS 候补区 / 名称规则 / 默认探测）。
 */
export const PRICE_GATED_PLATFORMS: ReadonlySet<string> = new Set([
  'openrouter',
  'routeway',
  'electronhub',
  'xkiro',
  'navy',
  'llm7',
  'aion',
  'requesty',
  'opencode',
  'bazaarlink',
  'nara',
  'kilo',
  'pollinations',
  'ovh',
]);

/** 免费判定用的 id 后缀：部分聚合平台（openrouter/routeway/electronhub/unorouter）
 *  以 `:free` 标记免费路由，个别（orcarouter）用 `-free`。仅作为双 0 价格之外的
 *  补充信号，且只在价格字段存在时使用。 */
export function isFreeRouteId(id: string): boolean {
  return id.endsWith(':free');
}
