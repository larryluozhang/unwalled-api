import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Regression tests for the A1 fix: a pre-commit keepalive flush (an SSE
// `: keepalive\n` comment with the HTTP 200 headers on the wire but NO
// response.created skeleton yet) must NOT be treated as a commit. When the
// upstream then errors before any real output, the stream must fail over to
// the next model in the chain on the same SSE connection (recording a cooldown
// on the failed provider), instead of dead-ending as response.failed.
//
// Mock only routeRequest so we can script the provider + exhaustion precisely;
// the rest of the router and the ratelimit module stay real (cooldown
// persistence is asserted via the in-memory DB).
const { mockRouteRequest } = vi.hoisted(() => ({ mockRouteRequest: vi.fn() }));
vi.mock('../../services/router.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/router.js')>();
  return { ...actual, routeRequest: mockRouteRequest };
});

import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, getUnifiedApiKey } from '../../db/index.js';

// Keepalive is read per-request from env. A 0 grace fires the first keepalive
// on the next event-loop tick; a tiny interval keeps them coming until commit.
process.env.RESPONSES_PRECOMMIT_KEEPALIVE_GRACE_MS = '0';
process.env.RESPONSES_PRECOMMIT_KEEPALIVE_MS = '1';

function fakeRoute(provider: any) {
  return {
    provider, modelId: 'fake-model', modelDbId: 9999, apiKey: 'k', keyId: 1,
    platform: 'fake', displayName: 'Fake Model', rpdLimit: null, tpdLimit: null,
  };
}

function retryableTimeout() {
  return Object.assign(new Error('fake provider stream timed out'), { status: 408 });
}

// A stream that hangs (yields nothing, so no commit) until the keepalive has had
// a chance to flush the SSE headers, then throws a retryable error.
async function* hangThenThrow(): AsyncGenerator<any> {
  await new Promise((r) => setTimeout(r, 50));
  throw retryableTimeout();
}

async function* good(): AsyncGenerator<any> {
  yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta: { content: 'the answer ' }, finish_reason: null }] };
  yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta: { content: 'is here' }, finish_reason: null }] };
  yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] };
}

// A stream that commits real content, then errors mid-stream.
async function* commitThenError(): AsyncGenerator<any> {
  yield { id: 'c', object: 'chat.completion.chunk', created: 0, model: 'fake-model', choices: [{ index: 0, delta: { content: 'partial ' }, finish_reason: null }] };
  throw retryableTimeout();
}

async function post(app: Express, path: string, body: any, key: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const addr = server.address() as any;
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  server.close();
  return { status: res.status, text };
}

function cooldownExpiry(): number | null {
  const row = getDb().prepare(
    "SELECT expires_at_ms FROM rate_limit_cooldowns WHERE platform = 'fake' AND model_id = 'fake-model' AND key_id = 1",
  ).get() as { expires_at_ms: number } | undefined;
  return row?.expires_at_ms ?? null;
}

function countEvent(text: string, event: string): number {
  return (text.match(new RegExp(`event: ${event}\\n`, 'g')) ?? []).length;
}

describe('/v1/responses keepalive pre-commit failover', () => {
  let app: Express;
  let key: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    key = getUnifiedApiKey();
  });

  beforeEach(() => {
    mockRouteRequest.mockReset();
    getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
    getDb().prepare('DELETE FROM rate_limit_usage').run();
  });

  it('fails over to the second provider after a keepalive-flush pre-commit error (no response.failed, one response.created)', async () => {
    const first = fakeRoute({ async chatCompletion() { throw new Error('nope'); }, streamChatCompletion: hangThenThrow });
    const second = fakeRoute({ async chatCompletion() { throw new Error('nope'); }, streamChatCompletion: good });
    mockRouteRequest
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);

    const { status, text } = await post(app, '/v1/responses', { input: 'hi', stream: true }, key);
    expect(status).toBe(200);

    // The first provider's pre-commit failure must NOT dead-end the stream.
    expect(text).not.toContain('response.failed');
    // The second provider's answer completes the SAME connection.
    expect(countEvent(text, 'response.created')).toBe(1);
    expect(text).toContain('response.completed');
    expect(text).toContain('the answer is here');

    // The failed first provider was benched (retryable failure → cooldown).
    const expiry = cooldownExpiry();
    expect(expiry).not.toBeNull();
    expect(expiry!).toBeGreaterThan(Date.now());
  });

  it('does NOT fail over once the stream has committed real content (response.failed, no second provider)', async () => {
    const first = fakeRoute({ async chatCompletion() { throw new Error('nope'); }, streamChatCompletion: commitThenError });
    const second = fakeRoute({ async chatCompletion() { throw new Error('nope'); }, streamChatCompletion: good });
    mockRouteRequest
      .mockReturnValueOnce(first)
      .mockReturnValueOnce(second);

    const { status, text } = await post(app, '/v1/responses', { input: 'hi', stream: true }, key);
    expect(status).toBe(200);

    // Committed stream: the error surfaces as response.failed, no failover.
    expect(text).toContain('response.failed');
    expect(text).not.toContain('response.completed');
    expect(text).toContain('partial ');
    expect(mockRouteRequest).toHaveBeenCalledTimes(1);
    // A mid-stream committed error still benches? No — this is the committed
    // branch: it returns 'committed' WITHOUT recordRetryableFailure, so there
    // must be no cooldown row for the provider.
    expect(cooldownExpiry()).toBeNull();
  });

  it('ends as an SSE response.failed (no ERR_HTTP_HEADERS_SENT) when keepalive flushed and no other model is available', async () => {
    mockRouteRequest.mockImplementation((_estimated: number, skipKeys?: Set<string>) => {
      if (skipKeys?.size) throw Object.assign(new Error('All models exhausted'), { status: 429 });
      return fakeRoute({ async chatCompletion() { throw new Error('nope'); }, streamChatCompletion: hangThenThrow });
    });

    const { status, text } = await post(app, '/v1/responses', { input: 'hi', stream: true }, key);
    // Exhausted ladder renders the failure. Headers are on the wire (keepalive
    // flushed), so it MUST be an SSE response.failed, not a JSON status, and the
    // request must complete without ERR_HTTP_HEADERS_SENT.
    expect(status).toBe(200);
    expect(text).toContain('response.failed');
    // A cooldown was recorded for the exhausted provider.
    expect(cooldownExpiry()).not.toBeNull();
  });
});
