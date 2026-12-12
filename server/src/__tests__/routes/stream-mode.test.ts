import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, setSetting, getSetting } from '../../db/index.js';
import { mintDashboardToken, isGatedApiPath } from '../helpers/auth.js';
import {
  AGENTROUTER_STREAM_MODE_SETTING,
  platformStreamMode,
  resolveStreamMode,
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

describe('platform stream mode resolution (che.48)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  afterEach(() => {
    delete process.env.CHE_AGENTROUTER_STREAM_MODE;
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, '');
  });

  it('defaults to ask', () => {
    expect(platformStreamMode('agentrouter')).toBe('ask');
  });

  it('follows the stored setting and env fallback, and falls through on junk', () => {
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, 'whole');
    expect(platformStreamMode('agentrouter')).toBe('whole');

    setSetting(AGENTROUTER_STREAM_MODE_SETTING, '');
    process.env.CHE_AGENTROUTER_STREAM_MODE = 'whole';
    expect(platformStreamMode('agentrouter')).toBe('whole');

    setSetting(AGENTROUTER_STREAM_MODE_SETTING, 'sideways');
    expect(platformStreamMode('agentrouter')).toBe('whole');
  });

  it('is only honoured on agentrouter; every other platform is fixed to ask', () => {
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, 'whole');
    expect(platformStreamMode('agentrouter')).toBe('whole');
    expect(platformStreamMode('groq')).toBe('ask');
    expect(supportsPerModelStreamMode('agentrouter')).toBe(true);
    expect(supportsPerModelStreamMode('groq')).toBe(false);
  });
});

describe('/api/settings/stream-mode (che.48)', () => {
  let app: Express;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    dashToken = mintDashboardToken();
  });

  afterEach(() => {
    delete process.env.CHE_AGENTROUTER_STREAM_MODE;
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, '');
  });

  it('reports ask by default and round-trips whole', async () => {
    const before = await request(app, 'GET', '/api/settings/stream-mode');
    expect(before.status).toBe(200);
    expect(before.body).toEqual({ agentrouter: 'ask' });

    const put = await request(app, 'PUT', '/api/settings/stream-mode', { agentrouter: 'whole' });
    expect(put.status).toBe(200);
    expect(put.body).toEqual({ agentrouter: 'whole' });
    expect(platformStreamMode('agentrouter')).toBe('whole');
    expect(getSetting(AGENTROUTER_STREAM_MODE_SETTING)).toBe('whole');

    const after = await request(app, 'GET', '/api/settings/stream-mode');
    expect(after.body).toEqual({ agentrouter: 'whole' });
  });

  it('rejects a mode it does not know', async () => {
    const bad = await request(app, 'PUT', '/api/settings/stream-mode', { agentrouter: 'grpc' });
    expect(bad.status).toBe(400);
    expect(platformStreamMode('agentrouter')).toBe('ask');
  });
});

describe('provider whole-mode streaming (che.48)', () => {
  let app: Express;

  afterEach(() => {
    delete process.env.CHE_AGENTROUTER_STREAM_MODE;
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, '');
    setSetting('agentrouter_upstream_api', '');
    vi.restoreAllMocks();
  });

  it('sends a single non-stream request and replays it as chunks', async () => {
    const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, 'whole');
    // gemini-4-* live on the chat wire; pin it so chatCompletion uses
    // /chat/completions instead of the responses endpoint.
    setSetting('agentrouter_upstream_api', 'chat');
    const provider = new OpenAICompatProvider({
      platform: 'agentrouter',
      name: 'AgentRouter',
      baseUrl: 'https://agentrouter.example.com/v1',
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
          model: 'gemini-4-neon',
          choices: [{ index: 0, message: { role: 'assistant', content: 'whole answer' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        }),
      } as any;
    });
    const chunks: any[] = [];
    for await (const chunk of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'gemini-4-neon')) {
      chunks.push(chunk);
    }
    expect(calls).toBe(1);
    expect(capturedBody.stream).toBeUndefined();
    expect(capturedBody.stream_options).toBeUndefined();
    // role frame first
    expect(chunks[0].choices[0].delta.role).toBe('assistant');
    // content, then terminal finish_reason, then usage
    expect(chunks[1].choices[0].delta.content).toBe('whole answer');
    expect(chunks[2].choices[0].delta).toEqual({});
    expect(chunks[2].choices[0].finish_reason).toBe('stop');
    expect(chunks[3].choices).toEqual([]);
    expect(chunks[3].usage).toEqual({ prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 });
  });

  it('falls through to a real stream when the platform does not support whole mode', async () => {
    const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, 'whole');
    setSetting('agentrouter_upstream_api', '');
    // groq ignores the agentrouter setting entirely — fixed to 'ask'
    const provider = new OpenAICompatProvider({
      platform: 'groq',
      name: 'Groq',
      baseUrl: 'https://api.groq.com/openai/v1',
    });
    let capturedBody: any = null;
    vi.spyOn(global, 'fetch').mockImplementation(async (url: any, init: any) => {
      capturedBody = JSON.parse(init.body);
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"content":"hi"},"finish_reason":null}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n'));
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
      return { ok: true, body: stream, headers: new Headers() } as any;
    });
    const chunks: any[] = [];
    for await (const chunk of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'm')) {
      chunks.push(chunk);
    }
    expect(capturedBody.stream).toBe(true);
    expect(chunks.length).toBeGreaterThan(0);
  });

  it('pins one model to whole while its siblings keep streaming (che.48)', async () => {
    const { OpenAICompatProvider } = await import('../../providers/openai-compat.js');
    const { getDb } = await import('../../db/index.js');
    // Platform default stays 'ask': only the broken relay is switched over.
    setSetting(AGENTROUTER_STREAM_MODE_SETTING, '');
    const db = getDb();
    db.prepare("DELETE FROM models WHERE platform = 'agentrouter' AND model_id IN (?, ?)")
      .run('gemini-4-neon', 'gpt-6.2-sol');
    const insert = db.prepare(
      "INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, key_id, upstream_api, stream_mode, endpoint_scope) VALUES ('agentrouter', ?, ?, 500, 500, '', 1, NULL, 'chat', ?, '')");
    insert.run('gemini-4-neon', 'Gemini 4 Neon', 'whole');
    insert.run('gpt-6.2-sol', 'GPT 6.2 Sol', '');
    try {
      expect(resolveStreamMode('agentrouter', 'gemini-4-neon')).toBe('whole');
      expect(resolveStreamMode('agentrouter', 'gpt-6.2-sol')).toBe('ask');
      expect(resolveStreamMode('agentrouter', 'gemini-4-carbon')).toBe('ask');

      const provider = new OpenAICompatProvider({
        platform: 'agentrouter', name: 'AgentRouter', baseUrl: 'https://agentrouter.example.com/v1',
      });
      let capturedBody: any = null;
      vi.spyOn(global, 'fetch').mockImplementation(async (_url: any, init: any) => {
        capturedBody = JSON.parse(init.body);
        return {
          ok: true,
          json: () => Promise.resolve({
            id: 'chatcmpl-pin', object: 'chat.completion', created: 1700000000, model: 'gemini-4-neon',
            choices: [{ index: 0, message: { role: 'assistant', content: 'pinned' }, finish_reason: 'stop' }],
          }),
        } as any;
      });
      const chunks: any[] = [];
      for await (const chunk of provider.streamChatCompletion('k', [{ role: 'user', content: 'hi' }], 'gemini-4-neon')) {
        chunks.push(chunk);
      }
      expect(capturedBody.stream).toBeUndefined();
      expect(chunks[1].choices[0].delta.content).toBe('pinned');
    } finally {
      db.prepare("DELETE FROM models WHERE platform = 'agentrouter' AND model_id IN (?, ?)")
        .run('gemini-4-neon', 'gpt-6.2-sol');
    }
  });
});
