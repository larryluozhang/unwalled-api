import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, setSetting, getDb } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  resolveStreamMode,
  pinnedStreamModeOf,
  supportsPerModelStreamMode,
} from '../../lib/upstream-stream-mode.js';

let dashToken = '';

async function request(app: Express, method: string, path: string, body?: any) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const url = `http://127.0.0.1:${addr.port}${path}`;
  const res = await fetch(url, {
    method,
    headers: {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(isGatedApiPath(path) ? { Authorization: `Bearer ${dashToken}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => null);
  server.close();
  return { status: res.status, body: data };
}

// A fresh agentrouter model row with an explicit stream_mode pin. endpoint_scope
// '' is the catalog convention the pin lookup reads.
function insertModel(modelId: string, streamMode: string) {
  const db = getDb();
  db.prepare("DELETE FROM models WHERE platform = 'agentrouter' AND model_id = ? AND endpoint_scope = ''").run(modelId);
  db.prepare(
    "INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, key_id, upstream_api, stream_mode, endpoint_scope) VALUES ('agentrouter', ?, ?, 500, 500, '', 1, NULL, 'chat', ?, '')",
  ).run(modelId, modelId, streamMode);
}

function removeModels(...modelIds: string[]) {
  const db = getDb();
  db.prepare(
    `DELETE FROM models WHERE platform = 'agentrouter' AND endpoint_scope = '' AND model_id IN (${modelIds.map(() => '?').join(', ')})`,
  ).run(...modelIds);
}

describe('key-level stream mode resolution (che.49)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    removeModels('gemini-4-neon', 'gpt-6.2-sol');
  });

  it('defaults to ask when neither the model pin nor the key pins a mode', () => {
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', undefined)).toBe('ask');
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', '')).toBe('ask');
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', 'sideways')).toBe('ask');
  });

  it('honours a key-row whole on ANY platform, including custom', () => {
    // No platform gate (che.49): the mode lives on the key row, so custom is
    // covered the same as agentrouter.
    expect(supportsPerModelStreamMode('agentrouter')).toBe(true);
    expect(supportsPerModelStreamMode('custom')).toBe(true);
    expect(supportsPerModelStreamMode('groq')).toBe(true);
    expect(resolveStreamMode('custom', 'some-relay-model', 'whole')).toBe('whole');
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', 'whole')).toBe('whole');
  });

  it('the model pin overrides the key row', () => {
    insertModel('gemini-4-neon', 'ask');
    expect(resolveStreamMode('agentrouter', 'gemini-4-neon', 'whole')).toBe('ask');
    expect(pinnedStreamModeOf('agentrouter', 'gemini-4-neon')).toBe('ask');
  });

  it('the key row overrides an unset model pin', () => {
    insertModel('gemini-4-neon', '');
    expect(resolveStreamMode('agentrouter', 'gemini-4-neon', 'whole')).toBe('whole');
    expect(pinnedStreamModeOf('agentrouter', 'gemini-4-neon')).toBeNull();
  });

  it('an unset model pin + an unset key both fall through to ask', () => {
    insertModel('gemini-4-neon', '');
    expect(resolveStreamMode('agentrouter', 'gemini-4-neon', '')).toBe('ask');
    expect(resolveStreamMode('agentrouter', 'gemini-4-neon', undefined)).toBe('ask');
  });
});

describe('the removed platform-wide /api/settings/stream-mode route (che.49)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  it('404s, since the platform-wide setting was dropped', async () => {
    const get = await request(app, 'GET', '/api/settings/stream-mode');
    expect(get.status).toBe(404);

    const put = await request(app, 'PUT', '/api/settings/stream-mode', { agentrouter: 'whole' });
    expect(put.status).toBe(404);
  });
});

describe('key-level PATCH round trip (che.49)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(() => {
    const db = getDb();
    db.prepare("DELETE FROM api_keys WHERE platform = 'groq'").run();
    vi.restoreAllMocks();
  });

  it('PATCH /api/keys/:id { streamMode: "whole" } writes the row and GET / reads it back', async () => {
    const db = getDb();
    db.prepare(
      "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('groq', 'g', 'e', 'i', 't', 'unknown', 1)",
    ).run();
    const row = db.prepare("SELECT id FROM api_keys WHERE platform = 'groq'").get() as { id: number };

    const patched = await request(app, 'PATCH', `/api/keys/${row.id}`, { streamMode: 'whole' });
    expect(patched.status).toBe(200);
    expect(patched.body.streamMode).toBe('whole');

    const stored = db.prepare("SELECT stream_mode FROM api_keys WHERE id = ?").get(row.id) as { stream_mode: string };
    expect(stored.stream_mode).toBe('whole');

    const listed = await request(app, 'GET', '/api/keys');
    expect(listed.status).toBe(200);
    const key = (listed.body as any[]).find((k: any) => k.id === row.id);
    expect(key.streamMode).toBe('whole');
  });

  it('PATCH rejects a streamMode outside the enum', async () => {
    const db = getDb();
    db.prepare(
      "INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag, status, enabled) VALUES ('groq', 'g', 'e', 'i', 't', 'unknown', 1)",
    ).run();
    const row = db.prepare("SELECT id FROM api_keys WHERE platform = 'groq'").get() as { id: number };

    const bad = await request(app, 'PATCH', `/api/keys/${row.id}`, { streamMode: 'grpc' });
    expect(bad.status).toBe(400);
    const stored = db.prepare("SELECT stream_mode FROM api_keys WHERE id = ?").get(row.id) as { stream_mode: string };
    expect(stored.stream_mode).toBe('');
  });
});

describe('key-level whole-mode streaming (che.49)', () => {
  let app: Express;

  afterEach(() => {
    delete process.env.CHE_AGENTROUTER_STREAM_MODE;
    setSetting('agentrouter_upstream_api', '');
    vi.restoreAllMocks();
  });

  it('a custom key pinned whole sends a single non-stream request and replays it as chunks', async () => {
    const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
    const provider = new OpenAICompatProvider({
      platform: 'custom',
      name: 'My Relay',
      baseUrl: 'https://relay.example.com/v1',
    });
    let calls = 0;
    let capturedBody: any = null;
    vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init: any) => {
      calls++;
      capturedBody = JSON.parse(init.body);
      return {
        ok: true,
        json: () => Promise.resolve({
          id: 'chatcmpl-whole-1',
          object: 'chat.completion',
          created: 1700000000,
          model: 'some-relay-model',
          choices: [{ index: 0, message: { role: 'assistant', content: 'whole answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        }),
      } as any;
    });
    const chunks: any[] = [];
    for await (const chunk of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'some-relay-model', { keyStreamMode: 'whole' })) {
      chunks.push(chunk);
    }
    expect(calls).toBe(1);
    expect(capturedBody.stream).toBeUndefined();
    expect(capturedBody.stream_options).toBeUndefined();
    expect(chunks[0].choices[0].delta.role).toBe('assistant');
    expect(chunks[1].choices[0].delta.content).toBe('whole answer');
    expect(chunks[2].choices[0].delta).toEqual({});
    expect(chunks[2].choices[0].finish_reason).toBe('stop');
    expect(chunks[3].choices).toEqual([]);
    expect(chunks[3].usage).toEqual({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
  });

  it('a model pin of ask overrides a whole key row and streams for real', async () => {
    const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
    insertModel('gemini-4-neon', 'ask');
    setSetting('agentrouter_upstream_api', 'chat');
    const provider = new OpenAICompatProvider({
      platform: 'agentrouter', name: 'AgentRouter', baseUrl: 'https://agentrouter.example.com/v1',
    });
    let capturedBody: any = null;
    vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init: any) => {
      capturedBody = JSON.parse(init.body);
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"gemini-4-neon","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"gemini-4-neon","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return { ok: true, body: stream, headers: new Headers() } as any;
    });
    try {
      const chunks: any[] = [];
      for await (const chunk of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'gemini-4-neon', { keyStreamMode: 'whole' })) {
        chunks.push(chunk);
      }
      expect(capturedBody.stream).toBe(true);
      expect(chunks.length).toBeGreaterThan(0);
    } finally {
      removeModels('gemini-4-neon');
    }
  });

  it('an unset model pin and an unset key stream for real', async () => {
    const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
    setSetting('agentrouter_upstream_api', 'chat');
    const provider = new OpenAICompatProvider({
      platform: 'agentrouter', name: 'AgentRouter', baseUrl: 'https://agentrouter.example.com/v1',
    });
    let capturedBody: any = null;
    vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init: any) => {
      capturedBody = JSON.parse(init.body);
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"gemini-4-carbon","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return { ok: true, body: stream, headers: new Headers() } as any;
    });
    const chunks: any[] = [];
    for await (const chunk of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'gemini-4-carbon', { keyStreamMode: '' })) {
      chunks.push(chunk);
    }
    expect(capturedBody.stream).toBe(true);
    expect(chunks.length).toBeGreaterThan(0);
  });
});
