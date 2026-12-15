import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { encrypt } from '../../lib/crypto.js';
import { getDb, initDb } from '../../db/index.js';

const validateKey = vi.hoisted(() => vi.fn());

vi.mock('../../providers/index.js', () => ({
  resolveProvider: () => ({ name: 'Radeon', validateKey }),
}));

const { checkKeyHealth, checkAllKeys, markKeyHealthyFromRequest } = await import('../../services/health.js');

// 401/403 laddered backoff: a transient upstream like Radeon occasionally rejects
// a valid credential in bursts. The checker must never auto-disable a key; it
// backs it off for 10m → 30m → 60m (capped), keeps enabled = 1, and re-probes
// after the window so the first 200 recovers it to 'healthy' on its own.

const MIN = 60 * 1000;
const BACKOFF = [10 * MIN, 30 * MIN, 60 * MIN, 60 * MIN];

describe('auth backoff ladder', () => {
  let nextId = 9000;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  beforeEach(() => {
    validateKey.mockReset();
    vi.restoreAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getDb().prepare('DELETE FROM api_keys').run();
  });

  function seedKey(): number {
    const id = ++nextId;
    const encrypted = encrypt('radeon-backoff-test-key');
    getDb().prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status)
      VALUES (?, 'radeon', 'backoff-test', ?, ?, ?, 1, 'unknown')
    `).run(id, encrypted.encrypted, encrypted.iv, encrypted.authTag);
    return id;
  }

  function backoffRow(id: number): {
    status: string;
    enabled: number;
    auth_failure_count: number;
    auth_backoff_until_ms: number | null;
  } {
    return getDb().prepare(
      'SELECT status, enabled, auth_failure_count, auth_backoff_until_ms FROM api_keys WHERE id = ?',
    ).get(id) as any;
  }

  it('writes 10m / 30m / 60m / 60m backoff on the 1st..4th rejection and never disables', async () => {
    const id = seedKey();
    validateKey.mockResolvedValue({ valid: false, error: 'HTTP 401 invalid key' });

    // A fixed clock makes the persisted backoff deadline deterministic.
    const t0 = 1_700_000_000_000;
    let t = t0;
    const now = () => t;

    for (let i = 0; i < 4; i++) {
      expect(await checkKeyHealth(id, { now })).toBe('invalid');
      const row = backoffRow(id);
      expect(row.status).toBe('invalid');
      expect(row.enabled).toBe(1); // never auto-disabled
      expect(row.auth_failure_count).toBe(i + 1);
      expect(row.auth_backoff_until_ms).toBe(t0 + BACKOFF[i]);
      // Each subsequent rejection reads the persisted count, not an in-memory map.
    }
  });

  it('clears the ladder and restores healthy when a probe succeeds', async () => {
    const id = seedKey();
    validateKey.mockResolvedValue({ valid: false, error: 'HTTP 401' });
    await checkKeyHealth(id, { now: () => 1 });
    expect(backoffRow(id).auth_failure_count).toBe(1);

    validateKey.mockResolvedValue(true);
    expect(await checkKeyHealth(id, { now: () => 2 })).toBe('healthy');
    expect(backoffRow(id)).toMatchObject({
      status: 'healthy',
      enabled: 1,
      auth_failure_count: 0,
      auth_backoff_until_ms: null,
    });
  });

  it('clears the ladder after a real request succeeds, even while status=invalid', async () => {
    const id = seedKey();
    validateKey.mockResolvedValue({ valid: false, error: 'HTTP 403' });
    await checkKeyHealth(id, { now: () => 1 });
    expect(backoffRow(id)).toMatchObject({ status: 'invalid', auth_failure_count: 1 });

    // A live request recovers the credential: clear the ladder so the next pass
    // re-probes immediately (the pass, not this call, flips status to healthy).
    markKeyHealthyFromRequest(id);
    expect(backoffRow(id)).toMatchObject({
      auth_failure_count: 0,
      auth_backoff_until_ms: null,
    });
  });
});

describe('health pass respects the backoff window', () => {
  let nextId = 9100;

  beforeAll(() => {
    initDb(':memory:');
  });

  beforeEach(() => {
    validateKey.mockReset();
    vi.restoreAllMocks();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    getDb().prepare('DELETE FROM api_keys').run();
  });

  function seedKeyWithBackoff(backoffUntilMs: number | null): number {
    const id = ++nextId;
    const encrypted = encrypt(`pass-${id}`);
    getDb().prepare(`
      INSERT INTO api_keys (id, platform, label, encrypted_key, iv, auth_tag, enabled, status, auth_backoff_until_ms, last_checked_at)
      VALUES (?, 'radeon', 'pass-test', ?, ?, ?, 1, 'invalid', ?, datetime('now', '-1 hour'))
    `).run(id, encrypted.encrypted, encrypted.iv, encrypted.authTag, backoffUntilMs);
    return id;
  }

  /** Fake clock driven by the injected sleep, so a pass costs no real time. */
  function fakeClock() {
    const state = { t: 0 };
    return {
      state,
      now: () => state.t,
      sleep: async (ms: number) => { state.t += ms; },
    };
  }

  it('skips a key still inside its backoff window, on both scheduled and forced passes', async () => {
    const cooling = seedKeyWithBackoff(60 * MIN); // fake clock starts at 0
    const ready = seedKeyWithBackoff(null);
    const clock = fakeClock();
    const checked: number[] = [];

    await checkAllKeys({
      now: clock.now,
      sleep: clock.sleep,
      concurrency: 1,
      check: async (keyId: number) => { checked.push(keyId); },
    });
    expect(checked).toEqual([ready]);

    // A forced pass must respect backoff too — no hammering the cooling key.
    checked.length = 0;
    await checkAllKeys({
      now: clock.now, sleep: clock.sleep, concurrency: 1, force: true,
      check: async (keyId: number) => { checked.push(keyId); },
    });
    expect(checked).toEqual([ready]);
    expect(cooling).toBeDefined();
  });

  it('probes a key again once its backoff window has elapsed', async () => {
    const id = seedKeyWithBackoff(10 * MIN);
    const clock = fakeClock();
    const checked: number[] = [];

    await checkAllKeys({
      now: clock.now, sleep: clock.sleep, concurrency: 1,
      check: async (keyId: number) => { checked.push(keyId); },
    });
    expect(checked).toEqual([]); // skipped at t=0

    // Advance the fake clock past the window and re-run.
    checked.length = 0;
    const later = fakeClock();
    later.state.t = 10 * MIN + 1;
    await checkAllKeys({
      now: later.now, sleep: later.sleep, concurrency: 1,
      check: async (keyId: number) => { checked.push(keyId); },
    });
    expect(checked).toEqual([id]);
  });
});
