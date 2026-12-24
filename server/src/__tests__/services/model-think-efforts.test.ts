import { describe, it, expect, beforeEach, vi } from 'vitest';
import { initDb, getDb } from '../../db/index.js';
import { parseModelCatalog, discoverEndpointModels } from '../../services/model-discovery.js';
import { registerCustomModels } from '../../services/custom-model-register.js';
import { runCustomModelSync } from '../../services/custom-model-sync.js';
import { buildModelListing } from '../../services/model-listing.js';
import { endpointScopeForBaseUrl } from '../../lib/endpoint-scope.js';

vi.mock('../../services/model-discovery.js', async () => {
  const actual = await vi.importActual('../../services/model-discovery.js');
  return { ...actual, discoverEndpointModels: vi.fn() };
});

const EFFORTS = { support: true as const, valid_efforts: ['low', 'high', 'max'], default_effort: 'high' };
const BASE_URL = 'https://upstream.example/v1';

describe('think_efforts metadata from discovery to model listing', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    process.env.DEV_MODE = 'true';
    process.env.NODE_ENV = 'test';
    process.env.UNIFY_MODELS = 'false';
    initDb(':memory:');
    getDb().exec('DELETE FROM fallback_config; DELETE FROM api_keys; DELETE FROM models; DELETE FROM requests;');
    vi.clearAllMocks();
  });

  it('parses Kimi think_efforts and supports_thinking_type, with reasoning.effort fallback', () => {
    const models = parseModelCatalog({
      data: [
        {
          id: 'm-direct',
          think_efforts: { support: true, valid_efforts: ['low', 'high', 'max', 'high'], default_effort: 'high' },
          supports_thinking_type: 'only',
          context_length: 1048576,
        },
        {
          id: 'm-fallback',
          reasoning: { type: 'only', effort: { valid: ['low', 'high', 'max'], default: 'max' } },
        },
        { id: 'm-off', think_efforts: { support: false, valid_efforts: ['low', 'high'] } },
        { id: 'm-empty', think_efforts: { support: true, valid_efforts: [] } },
      ],
    });
    const byId = new Map(models.map(m => [m.id, m]));
    expect(byId.get('m-direct')).toMatchObject({
      thinkEfforts: EFFORTS,
      supportsThinkingType: 'only',
      contextWindow: 1048576,
    });
    expect(byId.get('m-fallback')?.thinkEfforts).toEqual({
      support: true, valid_efforts: ['low', 'high', 'max'], default_effort: 'max',
    });
    expect(byId.get('m-off')?.thinkEfforts).toBeUndefined();
    expect(byId.get('m-empty')?.thinkEfforts).toBeUndefined();
  });

  it('registerCustomModels stores metadata and never wipes it on bare re-registration', () => {
    const first = registerCustomModels(getDb(), BASE_URL, 'sk-test', undefined, undefined, [{
      modelId: 'm1', displayName: null, contextWindow: 262144, thinkEfforts: EFFORTS, supportsThinkingType: 'only',
    }]);
    expect(first.registered[0]?.created).toBe(true);
    const row1 = getDb().prepare("SELECT context_window, think_efforts_json, supports_thinking_type FROM models WHERE model_id = 'm1'").get() as any;
    expect(row1.context_window).toBe(262144);
    expect(JSON.parse(row1.think_efforts_json)).toEqual(EFFORTS);
    expect(row1.supports_thinking_type).toBe('only');

    registerCustomModels(getDb(), BASE_URL, 'sk-test', undefined, undefined, [{ modelId: 'm1', displayName: null }]);
    const row2 = getDb().prepare("SELECT context_window, think_efforts_json, supports_thinking_type FROM models WHERE model_id = 'm1'").get() as any;
    expect(row2).toEqual(row1);
  });

  it('scheduled sync backfills think_efforts and context_window onto already-registered rows', async () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled, base_url)
      VALUES ('custom', 'up', 'enc', 'iv', 'tag', 'healthy', 1, ?)
    `).run(BASE_URL);
    registerCustomModels(db, BASE_URL, undefined, undefined, undefined, [{ modelId: 'existing-m', displayName: null }]);

    (discoverEndpointModels as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([{
      id: 'existing-m', ownedBy: null, contextWindow: 1048576, thinkEfforts: EFFORTS, supportsThinkingType: 'only',
    }]);

    const result = await runCustomModelSync(db);
    expect(result.added).toBe(0);
    expect(result.skipped).toBe(1);

    const scope = endpointScopeForBaseUrl(BASE_URL);
    const row = db.prepare("SELECT context_window, think_efforts_json, supports_thinking_type FROM models WHERE model_id = 'existing-m' AND endpoint_scope = ?").get(scope) as any;
    expect(row.context_window).toBe(1048576);
    expect(JSON.parse(row.think_efforts_json)).toEqual(EFFORTS);
    expect(row.supports_thinking_type).toBe('only');

    const listed = buildModelListing().models.find(m => m.id === 'existing-m');
    expect(listed?.thinkEfforts).toEqual(EFFORTS);
    expect(listed?.supportsThinkingType).toBe('only');
    expect(listed?.contextWindow).toBe(1048576);
  });

  it('model listing tolerates corrupt stored JSON without emitting think_efforts', () => {
    const db = getDb();
    db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, think_efforts_json)
      VALUES ('custom', 'corrupt-m', 'corrupt-m', 5, 5, 'Medium', 1, '{not-json')
    `).run();
    const listed = buildModelListing().models.find(m => m.id === 'corrupt-m');
    expect(listed?.thinkEfforts).toBeNull();
  });
});
