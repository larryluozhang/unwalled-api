import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import { AUDIT_PLATFORM_HEADER } from '../../lib/header-value.js';

// 2026-12-28 (paid-quota leak): the scheduled audit probes this gateway's
// /v1/chat/completions with a bare model id. The router resolved it across
// every platform carrying that id — including a PAID custom relay key — so a
// free/catalog model whose id also exists on a custom paid key could be
// billed to that key. The audit now sends X-Unwalled-Audit-Platform to scope
// the candidate pool to the audited platform only. This test pins that
// contract: a model id shared between a catalog platform and custom is served
// by the audit-pinned platform, and never falls through to the custom key.

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any, headers: Record<string, string> = {}) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(isGatedApiPath(path) && !('Authorization' in headers) ? { Authorization: `Bearer ${dashToken}` } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.text();
  server.close();
  let json: any = null;
  try { json = JSON.parse(data); } catch {}
  return { status: res.status, body: json };
}

function authHeaders() {
  return { Authorization: `Bearer ${getUnifiedApiKey()}` };
}

// Mirrors the seed shape other route tests use: groq (built-in base URL) plus
// a custom key whose base URL points at a distinct host, both carrying the SAME
// model_id so a bare resolution is ambiguous — exactly the audit leak.
function seedSharedModel(app: Express) {
  const db = getDb();
  const groqId = db.prepare(`
    INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled)
    VALUES ('groq', 'shared-model', 'Shared', 5, 5, 'Small', '', 1)
  `).run();
  db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 1, 1)').run(Number(groqId.lastInsertRowid));

  // Custom relay with its own base URL (paid key in production). Both keys go
  // through the real POST /api/keys path so they are encrypted like production.
  return Promise.all([
    request(app, 'POST', '/api/keys', { platform: 'groq', key: 'gsk_pinned_model_test', label: 'free-groq' }),
    request(app, 'POST', '/api/keys', {
      platform: 'custom',
      key: 'gsk_pinned_model_test',
      label: 'paid-relay',
      baseUrl: 'https://paid-relay.example/v1',
    }),
  ]).then(async () => {
    const cust = db.prepare("SELECT id FROM api_keys WHERE platform = 'custom' ORDER BY id DESC LIMIT 1").get() as { id: number };
    const customModel = db.prepare(`
      INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, monthly_token_budget, enabled, key_id)
      VALUES ('custom', 'shared-model', 'SharedCustom', 5, 5, 'Small', '', 1, ?)
    `).run(cust.id);
    db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, 2, 1)').run(Number(customModel.lastInsertRowid));
  });
}

describe('audit platform pinning on /v1/chat/completions (#paid-key leak)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  beforeEach(async () => {
    const db = getDb();
    db.prepare('DELETE FROM model_overrides').run();
    db.prepare('DELETE FROM requests').run();
    db.prepare('DELETE FROM fallback_config').run();
    db.prepare('DELETE FROM models').run();
    db.prepare('DELETE FROM api_keys').run();

    const origFetch = global.fetch;
    vi.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      const urlStr = typeof url === 'string' ? url : url.toString();
      if (urlStr.includes('api.groq.com')) {
        return {
          ok: true, json: () => Promise.resolve({
            id: 'chatcmpl-groq', object: 'chat.completion', created: 1, model: 'shared-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'SERVED_BY_GROQ' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
        } as any;
      }
      if (urlStr.includes('paid-relay.example')) {
        return {
          ok: true, json: () => Promise.resolve({
            id: 'chatcmpl-relay', object: 'chat.completion', created: 1, model: 'shared-model',
            choices: [{ index: 0, message: { role: 'assistant', content: 'SERVED_BY_CUSTOM' }, finish_reason: 'stop' }],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          }),
        } as any;
      }
      return origFetch(url, init);
    });

    await seedSharedModel(app);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('audit header pins the probe to the audited platform even when the id exists on custom', async () => {
    const { status, body } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'shared-model',
      messages: [{ role: 'user', content: 'ping' }],
      max_tokens: 256,
    }, { ...authHeaders(), [AUDIT_PLATFORM_HEADER]: 'groq' });
    expect(status).toBe(200);
    expect(body.choices[0].message.content).toBe('SERVED_BY_GROQ');
    // The request row records the served model_id; it must be the groq one.
    const row = getDb().prepare('SELECT platform, model_id FROM requests ORDER BY id DESC LIMIT 1').get() as any;
    expect(row.platform).toBe('groq');
  });

  it('pinning a platform with no route for the model 404s cleanly (never falls to another platform)', async () => {
    const { status } = await request(app, 'POST', '/v1/chat/completions', {
      model: 'shared-model',
      messages: [{ role: 'user', content: 'ping' }],
    }, { ...authHeaders(), [AUDIT_PLATFORM_HEADER]: 'nvidia' });
    expect(status).toBe(404);
  });
});
