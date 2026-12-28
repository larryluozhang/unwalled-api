import { beforeEach, describe, expect, it } from 'vitest';
import { initDb } from '../../db/index.js';
import { candidatePaidVerdict, PRICE_GATED_PLATFORMS } from '../../che/audit-candidate-gate.js';
import { PAID_MIXED_PLATFORMS, isPlatformAuditEnabled } from '../../che/audit-settings.js';

/** openrouter 实际返回（2026-12 GET /models）：字符串数字价格。 */
const openrouterPaid = {
  id: 'moonshotai/kimi-k3.2-flash',
  pricing: { prompt: '0.0000003', completion: '0.0000012' },
};
const openrouterFree = {
  id: 'z-ai/glm-5.3:free',
  pricing: { prompt: '0', completion: '0' },
};
const openrouterUnknown = {
  // -1 = 路由器按请求选模型（无固定价）：不可当免费。
  id: 'openrouter/auto',
  pricing: { prompt: '-1', completion: '-1' },
};

describe('candidatePaidVerdict (openrouter price gate)', () => {
  it('marks paid models paid and free models free (openrouter)', () => {
    expect(candidatePaidVerdict('openrouter', openrouterPaid)).toEqual({
      paid: true,
      reason: expect.stringContaining('prompt=0.0000003'),
    });
    expect(candidatePaidVerdict('openrouter', openrouterFree)).toEqual({ paid: false });
  });

  it('treats :free suffix as free even without pricing fields', () => {
    expect(candidatePaidVerdict('openrouter', { id: 'google/gemma-4-26b-a4b-it:free' }))
      .toEqual({ paid: false });
  });

  it('treats -1 (router-priced, unknown) as paid — never probe it', () => {
    expect(candidatePaidVerdict('openrouter', openrouterUnknown).paid).toBe(true);
  });

  it('treats numeric-zero pricing as free (not just string "0")', () => {
    expect(candidatePaidVerdict('openrouter', {
      id: 'openrouter/free',
      pricing: { prompt: 0, completion: 0 },
    })).toEqual({ paid: false });
  });

  it('fails closed: missing pricing on a non-:free id counts paid', () => {
    expect(candidatePaidVerdict('openrouter', { id: 'openai/gpt-6.2' }).paid).toBe(true);
    expect(candidatePaidVerdict('openrouter', {}).paid).toBe(true);
  });
});

describe('candidatePaidVerdict (other platform pricing shapes, live-verified 2026-12)', () => {
  it('routeway: price_per_million_t nesting, :free ids free', () => {
    expect(candidatePaidVerdict('routeway', {
      id: 'minimax-m4',
      pricing: { input: { price_per_million_t: 0.8 }, output: { price_per_million_t: 3.1 } },
    }).paid).toBe(true);
    expect(candidatePaidVerdict('routeway', {
      id: 'gemma-4-26b-a4b-it-chimerax:free',
      pricing: { input: { price_per_million_t: 0 }, output: { price_per_million_t: 0 } },
    })).toEqual({ paid: false });
  });

  it('electronhub: only :free ids are free (pricing types vary, all metered)', () => {
    expect(candidatePaidVerdict('electronhub', {
      id: 'gpt-4o',
      pricing: { type: 'per_million_tokens', input: 2.5, output: 10 },
    }).paid).toBe(true);
    expect(candidatePaidVerdict('electronhub', {
      id: 'gpt-oss-120b:free',
      pricing: { type: 'per_request', coefficient: 1 },
    })).toEqual({ paid: false });
  });

  it('xkiro: pricing.input/output per 1M tokens', () => {
    expect(candidatePaidVerdict('xkiro', {
      id: 'openai/gpt-6.1-sol',
      pricing: { input: 2, output: 10 },
    }).paid).toBe(true);
    expect(candidatePaidVerdict('xkiro', {
      id: 'qwen/qwen3.8-omni-flash:free',
      pricing: { input: 0, output: 0 },
    })).toEqual({ paid: false });
  });

  it('navy: premium=true models carry null pricing → paid', () => {
    expect(candidatePaidVerdict('navy', { id: 'gpt-6.2-sol', premium: true, pricing: null }).paid)
      .toBe(true);
    expect(candidatePaidVerdict('navy', {
      id: 'gemma-4-31b-it',
      premium: false,
      pricing: { prompt: '0.00000005', completion: '0.000000083' },
    }).paid).toBe(true);
    expect(candidatePaidVerdict('navy', {
      id: 'free-one',
      premium: false,
      pricing: { prompt: 0, completion: 0 },
    })).toEqual({ paid: false });
  });

  it('requesty: top-level input_price/output_price', () => {
    expect(candidatePaidVerdict('requesty', { id: 'tencent/hy4.1-flash', input_price: 7e-08, output_price: 2.81e-07 }).paid)
      .toBe(true);
    expect(candidatePaidVerdict('requesty', { id: 'google/gemma-4-31b-it', input_price: 0, output_price: 0 }))
      .toEqual({ paid: false });
  });

  it('opencode: cost.text.input/output.price', () => {
    expect(candidatePaidVerdict('opencode', {
      id: 'claude-sol-5',
      cost: { text: { input: { price: 3 }, output: { price: 15 } } },
    }).paid).toBe(true);
    expect(candidatePaidVerdict('opencode', {
      id: 'big-pickle',
      cost: { text: { input: { price: 0, cache: { read: 0, write: 0 } }, output: { price: 0 } } },
    })).toEqual({ paid: false });
  });

  it('nara: IDR per 1M fields', () => {
    expect(candidatePaidVerdict('nara', { id: 'claude-haiku-5.5', input_idr_per_1m: 2680.97, output_idr_per_1m: 13245.81 }).paid)
      .toBe(true);
    expect(candidatePaidVerdict('nara', { id: 'magi-2', input_idr_per_1m: 0, output_idr_per_1m: 0 }))
      .toEqual({ paid: false });
  });

  it('kilo: isFree boolean beats -1 pricing', () => {
    expect(candidatePaidVerdict('kilo', { id: 'kilo-auto/efficient', isFree: false, pricing: { prompt: '-1', completion: '-1' } }).paid)
      .toBe(true);
    expect(candidatePaidVerdict('kilo', { id: 'deepseek/deepseek-v4.1-flash:free', isFree: true }))
      .toEqual({ paid: false });
  });

  it('pollinations: paid_only boolean (340/537 paid, live)', () => {
    expect(candidatePaidVerdict('pollinations', { id: 'anthropic/claude-opus-5.6', paid_only: true }).paid)
      .toBe(true);
    expect(candidatePaidVerdict('pollinations', { id: 'openai/gpt-5.4-nano', paid_only: false }))
      .toEqual({ paid: false });
  });

  it('ovh: pricing.prompt/completion, zero rows are the anonymous free tier', () => {
    expect(candidatePaidVerdict('ovh', { id: 'nvr-tts-it-it', pricing: { prompt: '0', completion: '0', request: '0' } }))
      .toEqual({ paid: false });
    expect(candidatePaidVerdict('ovh', { id: 'gpt-oss-120b', pricing: { prompt: '0.00000047', completion: '0.00000319' } }).paid)
      .toBe(true);
  });

  it('llm7 and aion: pricing.input/output and prompt/completion', () => {
    expect(candidatePaidVerdict('llm7', { id: 'Qwen3.8-Flash', tier: 'pro', pricing: { input: 0.12, output: 0.42 } }).paid)
      .toBe(true);
    expect(candidatePaidVerdict('aion', { id: 'aion-labs/aion-2.0', pricing: { prompt: '0.0000008000', completion: '0.0000016000' } }).paid)
      .toBe(true);
  });

  it('unregistered pricing shape (e.g. openrouter on a gated platform with no id) stays fail-closed', () => {
    for (const platform of PRICE_GATED_PLATFORMS) {
      // 缺 id/pricing 的空对象一律判付费（fail-closed），不许探测。
      if (platform === 'pollinations') continue; // paid_only 缺省视为非付费（免费档为主）
      expect(candidatePaidVerdict(platform, {}).paid, platform).toBe(true);
    }
  });
});

describe('per-platform billing handling (audit settings + gate membership)', () => {
  beforeEach(() => {
    initDb(':memory:');
  });

  it('price-gated platforms keep openrouter/routeway filterable', () => {
    expect(PRICE_GATED_PLATFORMS.has('openrouter')).toBe(true);
    expect(PRICE_GATED_PLATFORMS.has('routeway')).toBe(true);
    expect(PRICE_GATED_PLATFORMS.has('google')).toBe(false);
    expect(PRICE_GATED_PLATFORMS.has('nvidia')).toBe(false);
  });

  it('fully-free or free-tier-first-party platforms stay out of the paid set', () => {
    // cloudflare is default-off (Neurons billing unverifiable) but is not in the
    // "free tier first-party" list above; it lives in the paid set.
    // google/nvidia/groq/cerebras/mistral/modelscope/zhipu 等免费目录平台不默认关。
    for (const platform of ['google', 'nvidia', 'groq', 'cerebras', 'mistral', 'modelscope', 'zhipu', 'sealion', 'cohere', 'aihorde']) {
      expect(PAID_MIXED_PLATFORMS.has(platform), platform).toBe(false);
    }
  });

  it('new pay-per-token / unresolvable platforms default audit off', () => {
    for (const platform of [
      'huggingface', 'github', 'agnes', 'septor', 'experiential', 'router9', 'bai',
      'orcarouter', 'unorouter', 'requesty', 'xkiro', 'navy', 'llm7', 'aion',
      'electronhub', 'opencode', 'bazaarlink', 'nara', 'kilo', 'pollinations', 'ovh', 'cloudflare',
    ]) {
      expect(isPlatformAuditEnabled(platform), platform).toBe(false);
    }
  });

  it('keeps existing siliconflow semantics untouched', () => {
    expect(PAID_MIXED_PLATFORMS.has('siliconflow')).toBe(true);
    expect(PAID_MIXED_PLATFORMS.has('siliconflow-cn')).toBe(true);
    expect(isPlatformAuditEnabled('siliconflow-cn')).toBe(false);
    // 名称规则类平台不受影响
    expect(isPlatformAuditEnabled('groq')).toBe(true);
  });
});
