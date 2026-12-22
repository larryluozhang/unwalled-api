import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest';

// Honest exhaustion statuses (P1): when the fallback ladder exhausts every
// candidate, the terminal status must say WHY it failed and when to retry —
// 413 when every attempt died on a context/size rejection, 429 + retryAtMs +
// Retry-After when every candidate is unavailable until a known time, 404 when
// the model is gone everywhere, 503 when nothing is configured at all, and 502
// (never 500, never a lying 429) for mixed/other upstream failures.

const { mockCheckKeyHealth } = vi.hoisted(() => ({ mockCheckKeyHealth: vi.fn() }));
vi.mock('../../services/health.js', () => ({ checkKeyHealth: mockCheckKeyHealth, markKeyHealthyFromRequest: vi.fn() }));

import { initDb, getDb } from '../../db/index.js';
import {
  runFallbackLoop,
  newFallbackState,
  exhaustedRetryError,
  routingExhaustionBody,
  exhaustionErrorPayload,
  setExhaustionHeaders,
  classifyAttemptError,
  type AttemptRecord,
  type AttemptErrorClass,
  type FallbackHooks,
} from '../../lib/fallback-loop.js';
import { isContextTooLargeError, isModelNotFoundError, isRetryableError, isUpstreamNoChannelError, modelRetirementSignal } from '../../lib/error-classify.js';
import { setCooldown } from '../../services/ratelimit.js';
import { zeroAttemptCooldownWaitMs, getZeroAttemptCooldownWaitMs } from '../../lib/fallback-loop.js';
import type { RouteResult } from '../../services/router.js';

let keySeq = 96_000;
function fakeRoute(overrides: Partial<RouteResult> = {}): RouteResult {
  const n = ++keySeq;
  return {
    provider: {} as any, modelId: 'fake-model', modelDbId: 962000 + n, apiKey: 'k',
    keyId: n, platform: 'fake', displayName: 'Fake Model',
    rpdLimit: null, tpdLimit: null,
    ...overrides,
  };
}

function hooksSkeleton(overrides: Partial<FallbackHooks>): FallbackHooks {
  return {
    state: newFallbackState(),
    timeBudgetMs: 0,
    route: () => fakeRoute(),
    dispatch: async () => 'done',
    logFailure: () => {},
    onFatal: () => {},
    onRoutingExhausted: () => {},
    onExhausted: () => {},
    ...overrides,
  };
}

const record = (classes: AttemptErrorClass[]): AttemptRecord[] =>
  classes.map((errorClass, i) => ({ platform: 'fake', modelId: `m${i}`, keyOrdinal: i + 1, errorClass }));

// Fake key-shaped fixture built at runtime: an obvious prefix + low-entropy filler.
const FAKE_KEY = 'sk-test-' + 'a'.repeat(20);

beforeAll(() => {
  process.env.ENCRYPTION_KEY = '0'.repeat(64);
  initDb(':memory:');
});

beforeEach(() => {
  mockCheckKeyHealth.mockReset();
  getDb().prepare('DELETE FROM rate_limit_cooldowns').run();
});

// ── isContextTooLargeError: real provider error shapes ───────────────────────

describe('isContextTooLargeError', () => {
  it('flags OpenAI-compat context_length_exceeded shapes (message and code)', () => {
    expect(isContextTooLargeError(Object.assign(
      new Error("OpenAI-compat API error 400: This model's maximum context length is 8192 tokens. However, your messages resulted in 10012 tokens. Please reduce the length of the messages."),
      { status: 400 },
    ))).toBe(true);
    expect(isContextTooLargeError(Object.assign(new Error('Bad request'), { status: 400, code: 'context_length_exceeded' }))).toBe(true);
    expect(isContextTooLargeError(new Error("400 {\"error\":{\"message\":\"...\",\"code\":\"context_length_exceeded\"}}"))).toBe(true);
  });

  it('flags Anthropic-style prompt-too-long shapes', () => {
    expect(isContextTooLargeError(Object.assign(
      new Error('Anthropic API error 400: prompt is too long: 210021 tokens > 200000 maximum'),
      { status: 400 },
    ))).toBe(true);
    expect(isContextTooLargeError(new Error('Input is too long for requested model.'))).toBe(true);
  });

  it('flags Google/Gemini token-limit shapes', () => {
    expect(isContextTooLargeError(Object.assign(
      new Error('Google API error 400: The input token count (1194286) exceeds the maximum number of tokens allowed (1048576).'),
      { status: 400 },
    ))).toBe(true);
    expect(isContextTooLargeError(new Error('request exceeds the maximum number of tokens'))).toBe(true);
  });

  it('flags Zhipu AI prompt-length 400s (error 1261: "Prompt exceeds max length")', () => {
    // #873: Zhipu returns HTTP 400 with "Prompt exceeds max length" for an
    // over-long context. Its wording matches none of the OpenAI/Anthropic/Google
    // markers, so it was mis-bucketed as provider_bad_request instead of
    // context_too_large.
    expect(isContextTooLargeError(Object.assign(
      new Error('Zhipu API error 400: Prompt exceeds max length. Please shorten the prompt or set a longer context length.'),
      { status: 400 },
    ))).toBe(true);
    expect(classifyAttemptError(Object.assign(
      new Error('Zhipu API error 400: Prompt exceeds max length.'),
      { status: 400 },
    ))).toBe('context_too_large');
  });

  it('flags literal HTTP 413s, including Groq TPM-ceiling 413s (Requested > Limit can never fit)', () => {
    expect(isContextTooLargeError(Object.assign(
      new Error('Groq API error 413: Request too large for model `llama-3.3-70b-versatile` in organization `org_x` on tokens per minute (TPM): Limit 30000, Requested 33476'),
      { status: 413 },
    ))).toBe(true);
    expect(isContextTooLargeError(new Error('API error 413: Payload Too Large'))).toBe(true);
    expect(isContextTooLargeError(new Error('Request entity too large'))).toBe(true);
    expect(isContextTooLargeError(new Error('Cloudflare API error 413: content too large'))).toBe(true);
  });

  it('does not flag rate limits, ordinary 400s, or upstream errors', () => {
    expect(isContextTooLargeError(Object.assign(new Error('429 Too Many Requests'), { status: 429 }))).toBe(false);
    expect(isContextTooLargeError(Object.assign(new Error('Groq API error 429: Rate limit reached on requests per day (RPD): Limit 1000'), { status: 429 }))).toBe(false);
    expect(isContextTooLargeError(Object.assign(new Error('Google API error 400: Invalid JSON payload received. Unknown name "x"'), { status: 400 }))).toBe(false);
    expect(isContextTooLargeError(Object.assign(new Error('Internal server error'), { status: 500 }))).toBe(false);
    expect(isContextTooLargeError(new Error('you have used up your daily free allocation of 10,000 neurons'))).toBe(false);
  });

  it('classifyAttemptError buckets context errors ahead of provider_bad_request', () => {
    // The OpenAI-compat shape contains "API error 400", which the generic
    // bad-request rule would otherwise swallow.
    expect(classifyAttemptError(Object.assign(
      new Error("OpenAI-compat API error 400: This model's maximum context length is 8192 tokens."),
      { status: 400 },
    ))).toBe('context_too_large');
    expect(classifyAttemptError(Object.assign(new Error('API error 413: Payload Too Large'), { status: 413 }))).toBe('context_too_large');
  });
});

// ── exhaustedRetryError: failure-kind → terminal-status taxonomy ─────────────

describe('exhaustedRetryError honest terminal statuses', () => {
  it('all attempts context-too-large → 413 invalid_request_error / context_length_exceeded', () => {
    const body = exhaustedRetryError(new Error('prompt is too long: 210000 tokens > 200000 maximum'), 20, {
      attempts: record(['context_too_large', 'context_too_large', 'context_too_large']),
    });
    expect(body.status).toBe(413);
    expect(body.kind).toBe('context_too_large');
    expect(body.type).toBe('invalid_request_error');
    expect(body.code).toBe('context_length_exceeded');
    expect(body.retryAtMs).toBeUndefined();
    expect(body.message).toContain('too large');
    expect(body.message).toContain('Attempt trail:');
  });

  it('the all-context 413 wins even when the last error is shaped like a generic provider 400', () => {
    // "API error 400" would match isProviderBadRequestError; the aggregate
    // unanimity must outrank the shape of whichever error came last.
    const lastError = Object.assign(
      new Error("OpenAI-compat API error 400: This model's maximum context length is 8192 tokens."),
      { status: 400 },
    );
    const body = exhaustedRetryError(lastError, 20, { attempts: record(['context_too_large', 'context_too_large']) });
    expect(body.status).toBe(413);
    expect(body.code).toBe('context_length_exceeded');
  });

  it('all attempts model-not-found → 404 model_not_found (no 410: the catalog keeps no removal tombstones)', () => {
    const body = exhaustedRetryError(Object.assign(new Error('no endpoints found'), { status: 404 }), 20, {
      attempts: record(['model_not_found', 'model_not_found']),
    });
    expect(body.status).toBe(404);
    expect(body.kind).toBe('model_not_found');
    expect(body.type).toBe('invalid_request_error');
    expect(body.code).toBe('model_not_found');
  });

  it('every candidate unavailable-until-known-time → 429 with retryAtMs from the soonest cooldown', () => {
    const before = Date.now();
    setCooldown('fake', 'benched-model', ++keySeq, 90_000);
    const body = exhaustedRetryError(Object.assign(new Error('429 Too Many Requests'), { status: 429 }), 20, {
      attempts: record(['rate_limited', 'daily_quota_exhausted', 'out_of_credits', 'forbidden']),
    });
    expect(body.status).toBe(429);
    expect(body.kind).toBe('rate_limit');
    expect(body.type).toBe('rate_limit_error');
    expect(body.code).toBe('rate_limit_exceeded');
    expect(body.retryAtMs).toBeGreaterThanOrEqual(before + 80_000);
    expect(body.retryAtMs).toBeLessThanOrEqual(Date.now() + 95_000);
  });

  it('the 429 omits retryAtMs when nothing is cooling down (no invented numbers)', () => {
    const body = exhaustedRetryError(new Error('429 Too Many Requests'), 20, {
      attempts: record(['rate_limited']),
    });
    expect(body.status).toBe(429);
    expect(body.retryAtMs).toBeUndefined();
  });

  it('mixed rate-limit + upstream-error → 502 (waiting is not a promise), never 500', () => {
    setCooldown('fake', 'benched-model', ++keySeq, 90_000); // a cooldown exists, but the mix forbids the 429
    const body = exhaustedRetryError(Object.assign(new Error('Bad Gateway'), { status: 502 }), 20, {
      attempts: record(['rate_limited', 'upstream_error']),
    });
    expect(body.status).toBe(502);
    expect(body.kind).toBe('upstream');
    expect(body.type).toBe('provider_error');
    expect(body.code).toBe('upstream_failed');
    expect(body.retryAtMs).toBeUndefined();
    expect(body.message).toContain('provider-side failure');
  });

  it('all upstream/network failures → 502 upstream_failed (upstream failed, not our bug)', () => {
    for (const classes of [['upstream_error', 'upstream_error'], ['timeout', 'upstream_error'], ['timeout', 'error']] as AttemptErrorClass[][]) {
      const body = exhaustedRetryError(Object.assign(new Error('fetch failed'), {}), 20, { attempts: record(classes) });
      expect(body.status).toBe(502);
      expect(body.code).toBe('upstream_failed');
    }
  });

  it('mixed context + rate-limit is neither a 413 nor a 429: falls through to 502', () => {
    const body = exhaustedRetryError(Object.assign(new Error('429'), { status: 429 }), 20, {
      attempts: record(['context_too_large', 'rate_limited']),
    });
    expect(body.status).toBe(502);
  });

  it('precedence: all-auth 502 and the aggregate 413 both outrank the circuit-breaker 503', () => {
    const auth = exhaustedRetryError(new Error('401'), 20, { attempts: record(['auth', 'auth']), breakerFails: 2 });
    expect(auth.status).toBe(502);
    expect(auth.kind).toBe('auth');
    expect(auth.code).toBe('provider_authentication_failed');

    const ctx = exhaustedRetryError(new Error('prompt is too long: 9 tokens > 8 maximum'), 20, {
      attempts: record(['context_too_large', 'context_too_large']),
      breakerFails: 2,
    });
    expect(ctx.status).toBe(413);
  });

  it('precedence: a breaker stop over a MIXED pool still renders the 503 breaker body', () => {
    const body = exhaustedRetryError(Object.assign(new Error('Bad Gateway'), { status: 502 }), 20, {
      attempts: record(['rate_limited', 'upstream_error']),
      breakerFails: 2,
    });
    expect(body.status).toBe(503);
    expect(body.code).toBe('upstream_unhealthy');
    expect(body.message).toContain('circuit-breaker');
  });

  it('legacy zero-attempt shape keeps the 429 contract', () => {
    const body = exhaustedRetryError(new Error('429 Too Many Requests'), 20);
    expect(body.status).toBe(429);
    expect(body.type).toBe('rate_limit_error');
  });
});

// ── routingExhaustionBody: zero attempts ran ─────────────────────────────────

describe('routingExhaustionBody (router gave up before any upstream was tried)', () => {
  it('empty chain / no diagnostics → 503 no_providers_configured', () => {
    const body = routingExhaustionBody({ message: 'All models exhausted.', status: 429, diagnostics: [] });
    expect(body.status).toBe(503);
    expect(body.type).toBe('service_unavailable');
    expect(body.code).toBe('no_providers_configured');
  });

  it('every candidate lacks a provider/usable key → 503 no_providers_configured', () => {
    const body = routingExhaustionBody({
      message: 'All models exhausted: 2 routes checked.',
      status: 429,
      diagnostics: [
        'openai/gpt-4o-mini: no enabled+healthy key for platform',
        'weird/x: no provider registered',
      ],
    });
    expect(body.status).toBe(503);
    expect(body.code).toBe('no_providers_configured');
  });

  it('every candidate rate-limited/on cooldown → 429 with retryAtMs', () => {
    const before = Date.now();
    setCooldown('fake', 'routing-benched', ++keySeq, 120_000);
    const body = routingExhaustionBody({
      message: 'All models exhausted: 2 routes checked.',
      status: 429,
      diagnostics: [
        'groq/llama-3.3-70b: 2 key(s) — cooldown:2',
        'google/gemini-2.0-flash: 1 key(s) — rpm/rpd-limit:1',
      ],
    });
    expect(body.status).toBe(429);
    expect(body.code).toBe('rate_limit_exceeded');
    expect(body.retryAtMs).toBeGreaterThanOrEqual(before + 110_000);
  });

  it('rate-limited candidates mixed with unconfigured ones still → 429 (the pool recovers by itself)', () => {
    const body = routingExhaustionBody({
      message: 'All models exhausted.',
      status: 429,
      diagnostics: [
        'groq/llama-3.3-70b: 1 key(s) — cooldown:1',
        'weird/x: no provider registered',
      ],
    });
    expect(body.status).toBe(429);
    expect(body.code).toBe('rate_limit_exceeded');
  });

  it('a cooldown mixed with a this-request provider skip still carries retryAtMs (never a bare 429)', () => {
    // The auto:kimi shape: route 963 failed with a socket error (platform
    // ruled out), route 1507 was already benched on a heuristic cooldown, and
    // the remaining rows are keyless. Before this, the mixed 'other' line made
    // routingExhaustionBody drop retryAtMs -> a bare 429 with no Retry-After.
    const resetAtMs = Date.now() + 90_000;
    const body = routingExhaustionBody({
      message: 'All models exhausted: 2 routes checked.',
      status: 429,
      diagnostics: [
        'custom/deepseek-v4.1-flash-1017: provider ruled out earlier this request',
        'custom/deepseek-v4.1-flash-1214: 1 key(s) — cooldown:1',
        '2 model(s) skipped: no enabled+healthy key for platform (modelscope, radeon)',
      ],
      soonestResetMs: resetAtMs,
    });
    expect(body.status).toBe(429);
    expect(body.code).toBe('rate_limit_exceeded');
    expect(body.retryAtMs).toBe(resetAtMs);
  });

  it('custom-key-mismatch alongside cooldown on the same line → 429 (not 503 no_providers_configured)', () => {
    const body = routingExhaustionBody({
      message: 'All models exhausted: 1 route checked (1 rate-limited or on cooldown).',
      status: 429,
      diagnostics: [
        'custom/kimi-for-coding: 6 key(s) — custom-key-mismatch:5, cooldown:1',
      ],
    });
    expect(body.status).toBe(429);
    expect(body.code).toBe('rate_limit_exceeded');
  });

  it('pure custom-key-mismatch with no time-bound gate still → 503 no_providers_configured', () => {
    const body = routingExhaustionBody({
      message: 'All models exhausted: 1 route checked.',
      status: 429,
      diagnostics: [
        'custom/kimi-for-coding: 5 key(s) — custom-key-mismatch:5',
      ],
    });
    expect(body.status).toBe(503);
    expect(body.code).toBe('no_providers_configured');
  });

  it('every candidate too small for the request → 413 context_length_exceeded', () => {
    const body = routingExhaustionBody({
      message: 'All models exhausted: 2 routes checked (2 prompt too large for the model).',
      status: 429,
      diagnostics: [
        'groq/llama-3.1-8b: context 8192 < estimated 50000',
        'groq/gpt-oss-120b: tpm_limit 8000 < estimated 50000',
      ],
    });
    expect(body.status).toBe(413);
    expect(body.code).toBe('context_length_exceeded');
    expect(body.type).toBe('invalid_request_error');
  });

  it('capability-filtered candidates keep the router status with a routing_exhausted code', () => {
    const body = routingExhaustionBody({
      message: 'All models exhausted.',
      status: 429,
      diagnostics: [
        'fake/text-only: no vision support',
        'groq/llama-3.3-70b: 1 key(s) — cooldown:1',
      ],
    });
    expect(body.status).toBe(429);
    expect(body.code).toBe('routing_exhausted');
  });
});

// ── Wire helpers: OpenAI error payload + Retry-After header ──────────────────

describe('exhaustionErrorPayload / setExhaustionHeaders', () => {
  it('the payload carries type/code/retryAtMs and omits absent fields', () => {
    const full = exhaustionErrorPayload({
      status: 429, kind: 'rate_limit', type: 'rate_limit_error', code: 'rate_limit_exceeded',
      retryAtMs: 1234, message: 'm',
    });
    expect(full).toEqual({ message: 'm', type: 'rate_limit_error', code: 'rate_limit_exceeded', retryAtMs: 1234 });

    const bare = exhaustionErrorPayload({ status: 502, kind: 'upstream', type: 'provider_error', message: 'm' });
    expect(bare).toEqual({ message: 'm', type: 'provider_error' });
    expect('retryAtMs' in bare).toBe(false);
  });

  it('Retry-After is ceil((retryAtMs - now) / 1000) seconds', () => {
    const headers: Record<string, string> = {};
    const res = { setHeader: (n: string, v: string) => { headers[n] = v; } };
    const now = Date.now();
    setExhaustionHeaders(res, {
      status: 429, kind: 'rate_limit', type: 'rate_limit_error', message: 'm',
      retryAtMs: now + 61_500,
    }, now);
    expect(headers['Retry-After']).toBe('62');
  });

  it('no Retry-After without a concrete retry time; an elapsed one clamps to 0', () => {
    const headers: Record<string, string> = {};
    const res = { setHeader: (n: string, v: string) => { headers[n] = v; } };
    setExhaustionHeaders(res, { status: 502, kind: 'upstream', type: 'provider_error', message: 'm' });
    expect(headers['Retry-After']).toBeUndefined();
    setExhaustionHeaders(res, { status: 429, kind: 'rate_limit', type: 'rate_limit_error', message: 'm', retryAtMs: Date.now() - 5_000 });
    expect(headers['Retry-After']).toBe('0');
  });
});

// ── End-to-end through the shared loop ───────────────────────────────────────

describe('runFallbackLoop renders honest exhaustion bodies', () => {
  it('an all-rate-limited chain exhausts into a 429 whose retryAtMs comes from the cooldowns the loop itself set', async () => {
    const before = Date.now();
    const onExhausted = vi.fn();
    const dispatch = vi.fn(async () => {
      throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
    });

    await runFallbackLoop(hooksSkeleton({
      maxRetries: 3,
      route: () => fakeRoute({ apiKey: FAKE_KEY }),
      dispatch,
      onExhausted,
    }));

    expect(onExhausted).toHaveBeenCalledTimes(1);
    const [body] = onExhausted.mock.calls[0];
    expect(body.status).toBe(429);
    expect(body.code).toBe('rate_limit_exceeded');
    // recordRetryableFailure benched each failed key, so the soonest expiry is real.
    expect(body.retryAtMs).toBeGreaterThan(before);
  });

  it('a rate-limit + upstream-5xx mix exhausts into a 502, not a lying 429', async () => {
    const onExhausted = vi.fn();
    let call = 0;
    const dispatch = vi.fn(async () => {
      call += 1;
      if (call === 1) throw Object.assign(new Error('429 Too Many Requests'), { status: 429 });
      throw Object.assign(new Error('Bad Gateway'), { status: 502 });
    });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 3, dispatch, onExhausted }));

    const [body] = onExhausted.mock.calls[0];
    expect(body.status).toBe(502);
    expect(body.kind).toBe('upstream');
    expect(body.code).toBe('upstream_failed');
  });

  it('an all-context-too-large chain exhausts into a 413', async () => {
    const onExhausted = vi.fn();
    const dispatch = vi.fn(async () => {
      throw Object.assign(
        new Error("OpenAI-compat API error 400: This model's maximum context length is 8192 tokens."),
        { status: 400 },
      );
    });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 2, dispatch, onExhausted }));

    const [body] = onExhausted.mock.calls[0];
    expect(body.status).toBe(413);
    expect(body.code).toBe('context_length_exceeded');
  });

  it('routing exhaustion with zero attempts hands the surface a ready 503 body when nothing is configured', async () => {
    const onRoutingExhausted = vi.fn();
    await runFallbackLoop(hooksSkeleton({
      route: () => {
        throw Object.assign(new Error('All models exhausted.'), {
          status: 429,
          diagnostics: ['openai/gpt-4o-mini: no enabled+healthy key for platform'],
        });
      },
      onRoutingExhausted,
    }));

    expect(onRoutingExhausted).toHaveBeenCalledTimes(1);
    const [lastError, , exhaustion] = onRoutingExhausted.mock.calls[0];
    expect(lastError).toBeNull();
    expect(exhaustion.status).toBe(503);
    expect(exhaustion.code).toBe('no_providers_configured');
  });

  it('waits out a near heuristic cooldown once, then retries and routes successfully', async () => {
    let cooldownSet = false;
    const dispatch = vi.fn(async () => 'done');
    const route = vi.fn(() => {
      if (!cooldownSet) {
        cooldownSet = true;
        throw Object.assign(new Error('All models exhausted: 1 route checked (1 rate-limited or on cooldown).'), {
          status: 429,
          diagnostics: ['custom/deepseek-v4.1-flash-1214: 1 key(s) — cooldown:1'],
          soonestResetMs: Date.now() + 15,
        });
      }
      return fakeRoute();
    });

    await runFallbackLoop(hooksSkeleton({ maxRetries: 3, route, dispatch }));

    expect(route).toHaveBeenCalledTimes(2);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it('does not sleep when the soonest reset is beyond the wait cap; renders 429 with retryAtMs', async () => {
    const onRoutingExhausted = vi.fn();
    const resetAtMs = Date.now() + 5 * 60_000;
    await runFallbackLoop(hooksSkeleton({
      maxRetries: 3,
      route: () => {
        throw Object.assign(new Error('All models exhausted: 1 route checked (1 rate-limited or on cooldown).'), {
          status: 429,
          diagnostics: ['custom/deepseek-v4.1-flash-1214: 1 key(s) — cooldown:1'],
          soonestResetMs: resetAtMs,
        });
      },
      onRoutingExhausted,
    }));

    expect(onRoutingExhausted).toHaveBeenCalledTimes(1);
    const [, , exhaustion] = onRoutingExhausted.mock.calls[0];
    expect(exhaustion.status).toBe(429);
    expect(exhaustion.retryAtMs).toBe(resetAtMs);
  });
});

describe('zeroAttemptCooldownWaitMs', () => {
  it('only treats a pure time-bound pool as waitable', () => {
    const before = Date.now();
    setCooldown('fake', 'waitshape', ++keySeq, 10_000);
    const timeBound = { diagnostics: ['fake/waitshape: 1 key(s) — cooldown:1'] };
    expect(zeroAttemptCooldownWaitMs(timeBound, 15_000, before)).toBeGreaterThan(0);
    expect(zeroAttemptCooldownWaitMs({ diagnostics: ['fake/waitshape: no vision support'] }, 15_000, before)).toBe(0);
    // A this-request skip (a sibling relay ruled out for THIS request) does not
    // block waiting: once the cooldown lapses the skipped endpoint is a fresh
    // candidate again on the next request, and the pool may still recover.
    expect(zeroAttemptCooldownWaitMs({
      diagnostics: [
        'fake/waitshape: 1 key(s) — cooldown:1',
        'fake/other: provider ruled out earlier this request',
      ],
    }, 15_000, before)).toBeGreaterThan(0);
  });

  it('respects the remaining retry budget and the wait cap', () => {
    const now = Date.now();
    setCooldown('fake', 'waitbudget', ++keySeq, 10_000);
    const routeErr = { diagnostics: ['fake/waitbudget: 1 key(s) — cooldown:1'] };
    expect(zeroAttemptCooldownWaitMs(routeErr, 15_000, now, 1_000)).toBe(0);
    expect(zeroAttemptCooldownWaitMs(routeErr, 5_000, now)).toBe(0);
  });

  it('honors FALLBACK_COOLDOWN_WAIT_MS and 0 disables the wait', () => {
    const original = process.env.FALLBACK_COOLDOWN_WAIT_MS;
    try {
      process.env.FALLBACK_COOLDOWN_WAIT_MS = '0';
      expect(getZeroAttemptCooldownWaitMs()).toBe(0);
    } finally {
      if (original === undefined) delete process.env.FALLBACK_COOLDOWN_WAIT_MS;
      else process.env.FALLBACK_COOLDOWN_WAIT_MS = original;
    }
  });
});

// ── Upstream no-channel / capacity 5xx vs. model-not-found ────────────────────
// AgentRouter (the Responses upstream) answers a model that currently has no
// available channel in its group with an HTTP 503 whose message carries the
// word "无可用渠道" — a CAPACITY condition, not a removed model. Before the
// isUpstreamNoChannelError split, isModelNotFoundError's "not found" text
// fallback bucketed that 503 as model_not_found and everyAttempt('model_not_found')
// exhausted into a client-facing 404 "stale catalog" that a retry-later 503
// should have been. These tests lock the split.
describe('upstream no-channel 503 vs. model-not-found', () => {
  const AGENTROUTER_NO_CHANNEL = Object.assign(
    new Error(
      'AgentRouter API error 503: 当前分组 core 下对于模型 gemini-4-neon 无可用渠道 (request id: 0f3a1c2e)',
    ),
    { status: 503 },
  );

  it('classifies a 503 "无可用渠道" as upstream_unavailable, not model_not_found', () => {
    expect(isModelNotFoundError(AGENTROUTER_NO_CHANNEL)).toBe(false);
    expect(isUpstreamNoChannelError(AGENTROUTER_NO_CHANNEL)).toBe(true);
    expect(classifyAttemptError(AGENTROUTER_NO_CHANNEL)).toBe('upstream_unavailable');
    // It is a transient, fail-over-able capacity condition.
    expect(isRetryableError(AGENTROUTER_NO_CHANNEL)).toBe(true);
  });

  it('recognizes the English no-channel phrasings on a 5xx', () => {
    for (const [msg, status] of [
      ['no available channel for model gemini-4-neon in group core', 503],
      ['no available providers for model gemini-4-neon', 503],
      ['group core has no channel for gemini-4-neon', 500],
    ]) {
      const err = Object.assign(new Error(msg), { status });
      expect(isUpstreamNoChannelError(err)).toBe(true);
      expect(classifyAttemptError(err)).toBe('upstream_unavailable');
    }
  });

  it('does not flag a no-channel phrase without a 5xx status', () => {
    // A 200/4xx body merely quoting the phrase is not capacity.
    expect(isUpstreamNoChannelError(new Error('no available channel'))).toBe(false);
    expect(isUpstreamNoChannelError(Object.assign(new Error('no available channel'), { status: 404 }))).toBe(false);
    // A bare 503 with no no-channel wording stays the generic upstream family.
    expect(isUpstreamNoChannelError(Object.assign(new Error('Bad Gateway'), { status: 503 }))).toBe(false);
    expect(classifyAttemptError(Object.assign(new Error('Bad Gateway'), { status: 503 }))).toBe('upstream_error');
  });

  it('a genuine 404 / "no endpoints found" (no 5xx) is still model_not_found', () => {
    expect(isModelNotFoundError(new Error('no endpoints found'))).toBe(true);
    expect(isModelNotFoundError(Object.assign(new Error('model not found'), { status: 404 }))).toBe(true);
    expect(classifyAttemptError(new Error('OpenRouter API error 404: Provider returned error'))).toBe('model_not_found');
  });

  it('a 5xx that leans on a "not found" wording no longer classifies as model_not_found', () => {
    // The very bug: a 503 whose body says "no endpoints found" must stay capacity.
    const err = Object.assign(new Error('API error 503: no endpoints found for gemini-4-neon'), { status: 503 });
    expect(isModelNotFoundError(err)).toBe(false);
    expect(classifyAttemptError(err)).toBe('upstream_error');
  });

  it('modelRetirementSignal still returns null for the Chinese 503 (no auto-retire)', () => {
    expect(modelRetirementSignal(AGENTROUTER_NO_CHANNEL)).toBeNull();
  });

  it('all attempts upstream_unavailable → exhausted 503, not 404', () => {
    const body = exhaustedRetryError(AGENTROUTER_NO_CHANNEL, 20, {
      attempts: record(['upstream_unavailable', 'upstream_unavailable']),
    });
    expect(body.status).toBe(503);
    expect(body.kind).toBe('unavailable');
    expect(body.type).toBe('service_unavailable');
    expect(body.code).toBe('upstream_no_channel');
    expect(body.message).toContain('no available channel');
    expect(body.message).toContain('Attempt trail:');
    expect(body.message).toContain('Last error:');
    expect(body.retryAtMs).toBeUndefined();
  });

  it('a mix of upstream_unavailable and model_not_found falls through to 502 (unanimity is required for either terminal)', () => {
    // everyAttempt('upstream_unavailable') and everyAttempt('model_not_found')
    // both require FULL unanimity; a mixed pool is not a promise of either, so it
    // renders the generic upstream 502 rather than guessing.
    const body = exhaustedRetryError(AGENTROUTER_NO_CHANNEL, 20, {
      attempts: record(['upstream_unavailable', 'model_not_found']),
    });
    expect(body.status).toBe(502);
    expect(body.code).toBe('upstream_failed');
  });

  it('a mix of upstream_unavailable and a generic upstream_error falls through to 502', () => {
    const body = exhaustedRetryError(Object.assign(new Error('Bad Gateway'), { status: 502 }), 20, {
      attempts: record(['upstream_unavailable', 'upstream_error']),
    });
    expect(body.status).toBe(502);
    expect(body.code).toBe('upstream_failed');
  });
});
