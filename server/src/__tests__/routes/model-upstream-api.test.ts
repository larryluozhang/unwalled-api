import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, setSetting, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  AGENTROUTER_UPSTREAM_API_SETTING,
  pinnedUpstreamApiOf,
  platformDefaultUpstreamApi,
  resolveUpstreamApi,
  supportsPerModelUpstreamApi,
} from '../../lib/upstream-api.js';
import { usesResponsesUpstream } from '../../lib/responses-upstream.js';

let dashToken = '';

const INSERT_MODEL_SQL = `
  INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled)
  VALUES (?, ?, ?, 500, 500, '', 1)
`;

function insertAgentrouterModel(modelId: string): number {
  return Number(getDb().prepare(INSERT_MODEL_SQL).run('agentrouter', modelId, modelId).lastInsertRowid);
}

function deleteAgentrouterModel(modelId: string): void {
  getDb().prepare("DELETE FROM fallback_config WHERE model_db_id IN (SELECT id FROM models WHERE platform = 'agentrouter' AND model_id = ?)").run(modelId);
  getDb().prepare("DELETE FROM models WHERE platform = 'agentrouter' AND model_id = ?").run(modelId);
  getDb().prepare("DELETE FROM model_overrides WHERE platform = 'agentrouter' AND model_id = ?").run(modelId);
}

async function request(app: Express, method: string, path: string, body?: any) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const isV1 = path.startsWith('/v1/');
  const res = await fetch(url, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
      ...(isV1 ? { Authorization: `Bearer ${getUnifiedApiKey()}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

describe('upstream wire resolution (che.46)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    delete process.env.CHE_AGENTROUTER_UPSTREAM_API;
    setSetting(AGENTROUTER_UPSTREAM_API_SETTING, '');
    vi.restoreAllMocks();
  });

  it('keeps every non-AgentRouter platform on the plain chat path', () => {
    expect(supportsPerModelUpstreamApi('groq')).toBe(false);
    expect(resolveUpstreamApi('groq', 'anything')).toBe('chat');
    expect(pinnedUpstreamApiOf('groq', 'anything')).toBeNull();
  });

  it('defaults AgentRouter to /v1/responses, the behavior before the setting existed', () => {
    delete process.env.CHE_AGENTROUTER_UPSTREAM_API;
    expect(platformDefaultUpstreamApi('agentrouter')).toBe('responses');
    expect(resolveUpstreamApi('agentrouter', 'gpt-6.2-sol')).toBe('responses');
  });

  it('follows the platform-default setting, and the env var when no setting is stored', () => {
    setSetting(AGENTROUTER_UPSTREAM_API_SETTING, 'chat');
    expect(resolveUpstreamApi('agentrouter', 'gemini-4-neon')).toBe('chat');

    setSetting(AGENTROUTER_UPSTREAM_API_SETTING, '');
    process.env.CHE_AGENTROUTER_UPSTREAM_API = 'chat';
    expect(platformDefaultUpstreamApi('agentrouter')).toBe('chat');

    // An unparseable stored value falls through instead of switching the wire.
    setSetting(AGENTROUTER_UPSTREAM_API_SETTING, 'sideways');
    expect(platformDefaultUpstreamApi('agentrouter')).toBe('chat');
  });

  it('lets a model row pin its own wire over the platform default', () => {
    const id = insertAgentrouterModel('gemini-4-test-pin');
    try {
      setSetting(AGENTROUTER_UPSTREAM_API_SETTING, 'responses');
      getDb().prepare("UPDATE models SET upstream_api = 'chat' WHERE id = ?").run(id);

      expect(pinnedUpstreamApiOf('agentrouter', 'gemini-4-test-pin')).toBe('chat');
      expect(resolveUpstreamApi('agentrouter', 'gemini-4-test-pin')).toBe('chat');
      // A sibling without a pin still follows the platform default.
      expect(resolveUpstreamApi('agentrouter', 'gpt-6.2-sol')).toBe('responses');
    } finally {
      deleteAgentrouterModel('gemini-4-test-pin');
    }
  });

  it('keeps custom endpoints on the historical AgentRouter model-id snapshot', () => {
    expect(usesResponsesUpstream('https://agentrouter.org/v1', 'custom', 'gpt-6-astra')).toBe(true);
    expect(usesResponsesUpstream('https://agentrouter.org/v1', 'custom', 'gemini-4-neon')).toBe(false);
  });
});

describe('upstream wire API (che.46)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(() => {
    delete process.env.CHE_AGENTROUTER_UPSTREAM_API;
    setSetting(AGENTROUTER_UPSTREAM_API_SETTING, '');
    vi.restoreAllMocks();
  });

  it('round-trips the platform default and reports it back', async () => {
    const before = await request(app, 'GET', '/api/settings/upstream-api');
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ agentrouter: 'responses', platforms: ['agentrouter'] });

    const put = await request(app, 'PUT', '/api/settings/upstream-api', { agentrouter: 'chat' });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ agentrouter: 'chat', platforms: ['agentrouter'] });
    expect(resolveUpstreamApi('agentrouter', 'gpt-6.2-sol')).toBe('chat');

    const after = await request(app, 'GET', '/api/settings/upstream-api');
    expect(after.body).toEqual({ agentrouter: 'chat', platforms: ['agentrouter'] });
  });

  it('rejects a wire the platform does not have', async () => {
    const bad = await request(app, 'PUT', '/api/settings/upstream-api', { agentrouter: 'grpc' });
    expect(bad.status).toBe(400);
    expect(platformDefaultUpstreamApi('agentrouter')).toBe('responses');
  });

  it('pins one AgentRouter model and leaves its siblings on the default', async () => {
    const id = insertAgentrouterModel('gemini-4-test-api');
    try {
      const { status, body } = await request(app, 'PATCH', `/api/models/${id}`, { upstreamApi: 'chat' });
      expect(status).toBe(200);
      expect(body.success).toBe(true);

      expect(resolveUpstreamApi('agentrouter', 'gemini-4-test-api')).toBe('chat');
      expect(resolveUpstreamApi('agentrouter', 'gpt-6.2-sol')).toBe('responses');

      const row = getDb().prepare('SELECT upstream_api FROM models WHERE id = ?').get(id) as { upstream_api: string };
      expect(row.upstream_api).toBe('chat');
      // The pin is a durable override, so a catalog sync cannot undo it.
      const override = getDb()
        .prepare("SELECT overrides_json FROM model_overrides WHERE platform = 'agentrouter' AND model_id = 'gemini-4-test-api'")
        .get() as { overrides_json: string };
      expect(JSON.parse(override.overrides_json)).toMatchObject({ upstreamApi: 'chat' });

      const listed = await request(app, 'GET', '/api/models');
      const item = listed.body.find((m: any) => m.id === id);
      expect(item.upstreamApi).toBe('chat');
      expect(item.overrideFields).toContain('upstreamApi');

      // The model detail page is built from /api/fallback, not /api/models:
      // when that payload omitted the pin, a saved wire rendered as "follow the
      // platform default" on the very page that set it.
      getDb().prepare('INSERT OR IGNORE INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, 1)').run(id);
      const chain = await request(app, 'GET', '/api/fallback');
      const entry = chain.body.find((m: any) => m.modelDbId === id);
      expect(entry.upstreamApi).toBe('chat');
    } finally {
      deleteAgentrouterModel('gemini-4-test-api');
    }
  });

  it('clears a pin back to the platform default on null', async () => {
    const id = insertAgentrouterModel('gemini-4-test-clear');
    try {
      await request(app, 'PATCH', `/api/models/${id}`, { upstreamApi: 'chat' });
      const cleared = await request(app, 'PATCH', `/api/models/${id}`, { upstreamApi: null });
      expect(cleared.status).toBe(200);

      const row = getDb().prepare('SELECT upstream_api FROM models WHERE id = ?').get(id) as { upstream_api: string };
      expect(row.upstream_api).toBe('');
      expect(resolveUpstreamApi('agentrouter', 'gemini-4-test-clear')).toBe('responses');
      expect(pinnedUpstreamApiOf('agentrouter', 'gemini-4-test-clear')).toBeNull();
    } finally {
      deleteAgentrouterModel('gemini-4-test-clear');
    }
  });

  it('refuses a wire pin on a platform whose roster has one wire', async () => {
    const target = getDb().prepare("SELECT id FROM models WHERE platform = 'groq' AND key_id IS NULL ORDER BY id LIMIT 1")
      .get() as { id: number } | undefined;
    if (!target) return; // catalog without groq rows: nothing to guard
    const { status } = await request(app, 'PATCH', `/api/models/${target.id}`, { upstreamApi: 'responses' });
    expect(status).toBe(400);
    const row = getDb().prepare('SELECT upstream_api FROM models WHERE id = ?').get(target.id) as { upstream_api: string };
    expect(row.upstream_api).toBe('');
  });
});
