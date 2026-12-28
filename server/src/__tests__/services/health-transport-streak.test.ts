import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../../lib/crypto.js';
import { getDb, initDb } from '../../db/index.js';

const validateKey = vi.hoisted(() => vi.fn());

vi.mock('../../providers/index.js', () => ({
  resolveProvider: () => ({ name: 'fake', validateKey }),
}));

const {
  checkKeyHealth,
  markKeyHealthyFromRequest,
  nextTransportStreak,
  TRANSPORT_FAILURE_STREAK_MAX,
  TRANSPORT_FAILURE_STREAK_MAX_SPAN_MS,
  TRANSPORT_STREAK_GAP_MS,
} = await import('../../services/health.js');

// A transport error (DNS / timeout / TLS) must not demote a key on its own, but
// that rule needs a ceiling: an endpoint that is gone entirely would otherwise
// stay 'healthy' forever. The streak tracker demotes once the streak crosses the
// count or span limit, and clears on any successful probe or live request.

const MIN = 60 * 1000;

describe('consecutive transport-failure streak', () => {
  let nextId = 12000;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    validateKey.mockReset();
    vi.restoreAllMocks();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    getDb().prepare('DELETE FROM api_keys').run();
  });

  function seedKey(status = 'healthy'): number {
    const id = ++nextId;
    const enc = encrypt(`streak-${id}`);
    getDb().prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status)
      VALUES (?, 'mistral', ?, ?, ?, ?, 1, ?)
    `).run(id, `streak-${id}`, enc.encrypted, enc.iv, enc.authTag, status);
    return id;
  }

  function row(id: number): {
    status: string;
    transport_failure_count: number;
    transport_streak_started_at_ms: number | null;
    transport_last_failure_at_ms: number | null;
  } {
    return getDb().prepare(`
      SELECT status, transport_failure_count, transport_streak_started_at_ms, transport_last_failure_at_ms
      FROM api_keys WHERE id = ?
    `).get(id) as any;
  }

  it('does not demote below the count limit', async () => {
    const id = seedKey();
    validateKey.mockRejectedValue(new Error('fetch failed'));
    for (let i = 0; i < TRANSPORT_FAILURE_STREAK_MAX - 1; i++) {
      await checkKeyHealth(id, { now: () => i * MIN });
    }
    const r = row(id);
    expect(r.status).toBe('healthy');
    expect(r.transport_failure_count).toBe(TRANSPORT_FAILURE_STREAK_MAX - 1);
  });

  it('demotes to error on the Nth consecutive transport failure', async () => {
    const id = seedKey();
    validateKey.mockRejectedValue(new Error('fetch failed'));
    let status = '';
    for (let i = 0; i < TRANSPORT_FAILURE_STREAK_MAX; i++) {
      status = await checkKeyHealth(id, { now: () => i * MIN });
    }
    expect(status).toBe('error');
    const r = row(id);
    expect(r.status).toBe('error');
    expect(r.transport_failure_count).toBe(TRANSPORT_FAILURE_STREAK_MAX);
  });

  it('demotes once the streak spans the maximum even with few failures', async () => {
    const id = seedKey();
    validateKey.mockRejectedValue(new Error('timeout'));
    // Failures stay inside the gap window (every 20m) but the streak spans 2h,
    // which crosses the span ceiling well before the count ceiling.
    const start = 1_000_000_000;
    const step = 20 * MIN;
    const countAt = TRANSPORT_FAILURE_STREAK_MAX_SPAN_MS / step; // 6 failures at 0..100m
    for (let i = 0; i < countAt; i++) {
      await checkKeyHealth(id, { now: () => start + i * step });
    }
    expect(row(id).status).toBe('healthy');
    await checkKeyHealth(id, { now: () => start + TRANSPORT_FAILURE_STREAK_MAX_SPAN_MS });
    expect(row(id).status).toBe('error');
  });

  it('a long gap starts a new streak instead of extending the old one', async () => {
    const id = seedKey();
    validateKey.mockRejectedValue(new Error('fetch failed'));
    await checkKeyHealth(id, { now: () => 0 });
    // Beyond the gap: the streak restarts at count 1, span 0.
    await checkKeyHealth(id, { now: () => TRANSPORT_STREAK_GAP_MS + 1 });
    const r = row(id);
    expect(r.transport_failure_count).toBe(1);
    expect(r.transport_streak_started_at_ms).toBe(TRANSPORT_STREAK_GAP_MS + 1);
    expect(r.status).toBe('healthy');
  });

  it('a successful probe clears the streak and restores healthy', async () => {
    const id = seedKey();
    validateKey.mockRejectedValue(new Error('fetch failed'));
    for (let i = 0; i < TRANSPORT_FAILURE_STREAK_MAX; i++) {
      await checkKeyHealth(id, { now: () => i * MIN });
    }
    expect(row(id).status).toBe('error');

    validateKey.mockResolvedValue(true);
    expect(await checkKeyHealth(id, { now: () => 100 * MIN })).toBe('healthy');
    expect(row(id)).toMatchObject({
      status: 'healthy',
      transport_failure_count: 0,
      transport_streak_started_at_ms: null,
      transport_last_failure_at_ms: null,
    });
  });

  it('a successful live request clears the streak counters', async () => {
    const id = seedKey('error');
    v0Seed(id);
    markKeyHealthyFromRequest(id);
    expect(row(id)).toMatchObject({
      status: 'healthy',
      transport_failure_count: 0,
      transport_streak_started_at_ms: null,
      transport_last_failure_at_ms: null,
    });
  });
});

function v0Seed(id: number): void {
  getDb().prepare(`
    UPDATE api_keys SET transport_failure_count = 5,
           transport_streak_started_at_ms = 1000, transport_last_failure_at_ms = 2000
    WHERE id = ?
  `).run(id);
}

describe('nextTransportStreak unit', () => {
  it('first failure starts the streak at now', () => {
    expect(nextTransportStreak(undefined, 1000)).toEqual({ count: 1, startedAtMs: 1000, lastAtMs: 1000 });
  });

  it('continues while the gap is within the window, keeping the start time', () => {
    const s = nextTransportStreak({ count: 2, startedAtMs: 1000, lastAtMs: 2000 }, 2000 + TRANSPORT_STREAK_GAP_MS);
    expect(s).toEqual({ count: 3, startedAtMs: 1000, lastAtMs: 2000 + TRANSPORT_STREAK_GAP_MS });
  });

  it('restarts after a gap larger than the window', () => {
    const now = 2000 + TRANSPORT_STREAK_GAP_MS + 1;
    const s = nextTransportStreak({ count: 4, startedAtMs: 1000, lastAtMs: 2000 }, now);
    expect(s).toEqual({ count: 1, startedAtMs: now, lastAtMs: now });
  });
});
