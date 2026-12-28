import { describe, expect, it } from 'vitest';
import {
  defaultModelsUrlFor,
  discoveryExclusionReason,
  getAllProviders,
  getProvider,
  modelsAuthToken,
} from '../../providers/index.js';

describe('defaultModelsUrlFor (model-audit discovery endpoint)', () => {
  it('derives <baseUrl>/models from the registry for OpenAI-compatible platforms', () => {
    expect(defaultModelsUrlFor('nvidia')).toBe('https://integrate.api.nvidia.com/v1/models');
    expect(defaultModelsUrlFor('agnes')).toBe('https://apihub.agnes-ai.com/v1/models');
    expect(defaultModelsUrlFor('openrouter')).toBe('https://openrouter.ai/api/v1/models');
    expect(defaultModelsUrlFor('routeway')).toBe('https://api.routeway.ai/v1/models');
    expect(defaultModelsUrlFor('sealion')).toBe('https://api.sea-lion.ai/v1/models');
    expect(defaultModelsUrlFor('github')).toBe('https://models.github.ai/inference/models');
    expect(defaultModelsUrlFor('huggingface')).toBe('https://router.huggingface.co/v1/models');
    // Previously-mapped platforms still resolve to the same URLs, now from the registry.
    expect(defaultModelsUrlFor('groq')).toBe('https://api.groq.com/openai/v1/models');
    expect(defaultModelsUrlFor('cerebras')).toBe('https://api.cerebras.ai/v1/models');
    expect(defaultModelsUrlFor('modelscope')).toBe('https://api-inference.modelscope.cn/v1/models');
    expect(defaultModelsUrlFor('zhipu')).toBe('https://open.bigmodel.cn/api/paas/v4/models');
    expect(defaultModelsUrlFor('siliconflow-cn')).toBe('https://api.siliconflow.cn/v1/models');
    expect(defaultModelsUrlFor('volcengine')).toBe('https://ark.cn-beijing.volces.com/api/v3/models');
    expect(defaultModelsUrlFor('qianfan')).toBe('https://qianfan.baidubce.com/v2/models');
    expect(defaultModelsUrlFor('xfyun')).toBe('https://spark-api-open.xf-yun.com/v1/models');
    expect(defaultModelsUrlFor('longcat')).toBe('https://api.longcat.chat/openai/v1/models');
    expect(defaultModelsUrlFor('moonshot')).toBe('https://api.moonshot.cn/v1/models');
    // Dedicated adapters that expose a fixed /models route.
    expect(defaultModelsUrlFor('aihorde')).toBe('https://oai.aihorde.net/v1/models');
    expect(defaultModelsUrlFor('cohere')).toBe('https://api.cohere.ai/compatibility/v1/models');
  });

  it('covers every registered provider except the documented exclusions', () => {
    // custom/sail: functional exclusions; bai/anyapi/reka: /models needs auth
    // and carries no pricing metadata (live 401s). cloudflare stays discoverable
    // (account-scoped URL) and is default-off in audit settings instead.
    const excludedPlatforms = new Set(['custom', 'sail', 'bai', 'anyapi', 'reka']);
    for (const provider of getAllProviders()) {
      const url = defaultModelsUrlFor(provider.platform);
      if (excludedPlatforms.has(provider.platform)) {
        expect(url, provider.platform).toBeUndefined();
        expect(discoveryExclusionReason(provider.platform), provider.platform).toBeTruthy();
      } else if (provider.platform === 'cloudflare') {
        // Account-scoped URL: needs the key to derive the account id.
        expect(url).toBeUndefined();
        expect(defaultModelsUrlFor('cloudflare', 'acct:tok')).toMatch(/^https:\/\/.+\/models$/);
      } else {
        expect(url, provider.platform).toMatch(/^https:\/\/.+\/models$/);
      }
    }
  });

  it('keeps google on its native v1beta catalog', () => {
    expect(defaultModelsUrlFor('google')).toBe('https://generativelanguage.googleapis.com/v1beta/models');
  });

  it('builds the account-scoped cloudflare catalog URL from the account_id:token key', () => {
    expect(defaultModelsUrlFor('cloudflare', 'acct123:secret-token'))
      .toBe('https://api.cloudflare.com/client/v4/accounts/acct123/ai/v1/models');
    // No account id to scope the URL with → skip discovery rather than guess a host.
    expect(defaultModelsUrlFor('cloudflare')).toBeUndefined();
    expect(defaultModelsUrlFor('cloudflare', ':token-only')).toBeUndefined();
  });

  it('excludes custom (per-key base_url), sail (responses-only chat API) and unverifiable auth-only platforms', () => {
    expect(defaultModelsUrlFor('custom')).toBeUndefined();
    expect(defaultModelsUrlFor('sail')).toBeUndefined();
    expect(defaultModelsUrlFor('sail', 'any-key')).toBeUndefined();
    expect(discoveryExclusionReason('custom')).toContain('base_url');
    expect(discoveryExclusionReason('sail')).toContain('/v1/responses');
    expect(discoveryExclusionReason('bai')).toBeTruthy();
    expect(discoveryExclusionReason('anyapi')).toBeTruthy();
    expect(discoveryExclusionReason('reka')).toBeTruthy();
    expect(discoveryExclusionReason('nvidia')).toBeUndefined();
  });

  it('returns undefined for an unregistered platform', () => {
    expect(defaultModelsUrlFor('not-a-platform')).toBeUndefined();
  });

  it('sends the token part of a cloudflare key as the bearer', () => {
    expect(modelsAuthToken('cloudflare', 'acct123:secret-token')).toBe('secret-token');
    expect(modelsAuthToken('cloudflare', 'acct123:secret:with:colons')).toBe('secret:with:colons');
    expect(modelsAuthToken('cloudflare', 'no-separator')).toBe('no-separator');
    expect(modelsAuthToken('nvidia', 'nvapi-abc')).toBe('nvapi-abc');
  });

  it('baseUrl is public on OpenAICompatProvider so the registry can derive the catalog URL', () => {
    const nvidia = getProvider('nvidia') as { baseUrl?: string; modelsUrl?: string };
    expect(nvidia.baseUrl).toBe('https://integrate.api.nvidia.com/v1');
    expect(nvidia.modelsUrl).toBe('https://integrate.api.nvidia.com/v1/models');
  });
});
