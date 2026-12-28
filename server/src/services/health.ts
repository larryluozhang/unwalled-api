import { getDb } from '../db/index.js';
import { resolveProvider } from '../providers/index.js';
import { decrypt } from '../lib/crypto.js';
import { decryptProxyUrl } from '../lib/key-proxy.js';
import { withKeyProxy } from '../lib/proxy.js';
import type { Platform, KeyStatus } from '@freellmapi/shared/types.js';
import { inferQuotaPoolKey } from './provider-quota.js';
import { updateDegradationState } from './degradation.js';
import type { Scheduler } from '../lib/scheduler.js';
import { sanitizeProviderErrorMessage } from '../lib/error-redaction.js';
import { providerLog } from '../lib/server-logs.js';

const CHECK_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
const DEFAULT_HEALTH_CHECK_CONCURRENCY = 8;
const DEFAULT_MIN_SPACING_MS = 1000;

/** Base cadence of the scheduled pass (jittered per run, see
 *  nextHealthCheckDelayMs). Exported for tests. */
export const HEALTH_CHECK_INTERVAL_MS = CHECK_INTERVAL_MS;

// Jitter applied to every scheduled interval, ±20% (4–6 minutes). Two gateways
// started by the same deploy — or one gateway restarted on a cron — otherwise
// probe the same provider on the same phase forever; a per-run offset breaks
// that lock-step and keeps the average cadence at 5 minutes.
const CHECK_INTERVAL_JITTER = 0.2;

// A key validated more recently than this is skipped by the scheduled pass:
// re-asking a provider about a credential it just answered for is exactly the
// traffic #553 is about. Below the jittered minimum interval (4 minutes) so a
// short interval can never skip a whole pass' worth of keys.
export const RECENT_CHECK_SKIP_MS = 3.5 * 60 * 1000;

// Wall-clock ceiling for one pass. Per-provider spacing is compressed rather
// than allowed to push a pass past this, so a large fleet still finishes well
// inside the interval it is scheduled on and the dashboard never shows
// statuses from two passes ago.
export const HEALTH_PASS_TIME_BUDGET_MS = CHECK_INTERVAL_MS / 2;

/** Parallel key probes per health pass. Tunable because the right number depends
 *  on how many keys share one provider; 0 or a bad value falls back to the default. */
function getHealthCheckConcurrency(): number {
  return positiveIntEnv(process.env.HEALTH_CHECK_CONCURRENCY, DEFAULT_HEALTH_CHECK_CONCURRENCY);
}

/** Minimum gap between two probes aimed at the SAME provider (per platform +
 *  base_url). Tunable for operators who know their provider tolerates more or
 *  want to be gentler still; 0 or a bad value falls back to the default. */
function getMinSpacingMs(): number {
  return positiveIntEnv(process.env.HEALTH_CHECK_MIN_SPACING_MS, DEFAULT_MIN_SPACING_MS);
}

function positiveIntEnv(raw: string | undefined, fallback: number): number {
  if (raw !== undefined && raw.trim() !== '') {
    const n = Number(raw);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return fallback;
}

// Stair-step backoff for confirmed 401/403 rejections, per key. A key that
// fails a probe is left enabled and marked 'invalid' for a laddered cooldown,
// then re-probed; the first 200 brings it back to 'healthy' on its own. This
// replaces the old behaviour of auto-disabling (`enabled = 0`) after three
// consecutive rejections, which permanently benched transient upstreams like
// Radeon. The state lives on the api_keys row (auth_failure_count +
// auth_backoff_until_ms), not in memory, so a gateway restart does not forget
// where a key is in its ladder and the health pass can skip cooling keys with a
// WHERE clause. Auto-disable is preserved only as a manual operator action.
//
// The 1st confirmed failure backs off 10m, the 2nd 30m, the 3rd and beyond 60m
// (capped at 60m — a key is never permanently disabled by the checker).
const AUTH_BACKOFF_STEPS_MS = [
  10 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
];

/** Next backoff duration for a key that has just hit `count` consecutive
 *  failures (1-based). Capped at the final step. */
function authBackoffMsFor(count: number): number {
  const last = AUTH_BACKOFF_STEPS_MS[AUTH_BACKOFF_STEPS_MS.length - 1]!;
  return AUTH_BACKOFF_STEPS_MS[Math.min(count, AUTH_BACKOFF_STEPS_MS.length) - 1] ?? last;
}

// ── Consecutive transport-error streak ───────────────────────────────────────
// A transport error (DNS / timeout / TLS) says nothing about the credential, so
// one must not demote a key — see the catch block in checkKeyHealth. But that
// rule has no ceiling: an endpoint that is gone entirely (a retired local
// service, a deleted port forward) keeps its row at 'healthy' forever, because
// the scheduled pass is its only probe and it never changes the verdict. This
// tracker caps the streak so a dead endpoint eventually leaves rotation.
//
// Calibration from production (8 days of server_logs, 33 keys): ordinary keys
// top out at 8 consecutive transport failures over ~0.7h, while a genuinely
// dead endpoint (key 43, retired local port) reached 266 failures over 23.9h and
// a hung sidecar (key 35) 101 over 8.9h. A streak is capped at either 12
// consecutive failures OR a 2-hour span, whichever comes first.
//
// A gap larger than TRANSPORT_STREAK_GAP_MS starts a new streak: a failure now
// after a long healthy stretch is new evidence, not an extension of an old
// incident. With the 5-minute pass cadence this only matters if the gateway was
// down or the key sat out several passes.
export const TRANSPORT_FAILURE_STREAK_MAX = positiveIntEnv(process.env.TRANSPORT_FAILURE_STREAK_MAX, 12);
export const TRANSPORT_FAILURE_STREAK_MAX_SPAN_MS = 2 * 60 * 60 * 1000;
export const TRANSPORT_STREAK_GAP_MS = 30 * 60 * 1000;

export interface TransportStreakState {
  count: number;
  startedAtMs: number;
  lastAtMs: number;
}

/** Fold a new transport failure into the streak on the row. Returns the next
 *  state; a gap beyond TRANSPORT_STREAK_GAP_MS restarts the streak. */
export function nextTransportStreak(
  prev: { count?: number | null; startedAtMs?: number | null; lastAtMs?: number | null } | undefined,
  nowMs: number,
): TransportStreakState {
  const count = prev?.count ?? 0;
  const startedAtMs = prev?.startedAtMs ?? null;
  const lastAtMs = prev?.lastAtMs ?? null;
  const continues =
    count > 0 && startedAtMs != null && lastAtMs != null && (nowMs - lastAtMs) <= TRANSPORT_STREAK_GAP_MS;
  return {
    count: continues ? count + 1 : 1,
    startedAtMs: continues ? startedAtMs : nowMs,
    lastAtMs: nowMs,
  };
}

function transportStreakExceeded(streak: TransportStreakState): boolean {
  return (
    streak.count >= TRANSPORT_FAILURE_STREAK_MAX ||
    (streak.lastAtMs - streak.startedAtMs) >= TRANSPORT_FAILURE_STREAK_MAX_SPAN_MS
  );
}

export async function checkKeyHealth(keyId: number, opts: { now?: () => number } = {}): Promise<KeyStatus> {
  const db = getDb();
  const row = db.prepare('SELECT * FROM api_keys WHERE id = ?').get(keyId) as any;
  if (!row) return 'error';

  const provider = resolveProvider(row.platform as Platform, row.base_url);
  if (!provider) return 'error';

  const now = opts.now ?? Date.now;

  try {
    const apiKey = decrypt(row.encrypted_key, row.iv, row.auth_tag);
    // #590: probe the key from the same exit its traffic uses. A key that is
    // only reachable through its own proxy (the reason to set one) would
    // otherwise be validated direct, fail, and be backed off while real requests
    // through the proxy were working fine.
    const validation = await withKeyProxy(decryptProxyUrl(row), () => provider.validateKey(apiKey, {
      platform: row.platform as Platform,
      keyId,
      quotaPoolKey: inferQuotaPoolKey(row.platform as Platform, null, row.base_url),
      endpoint: 'models',
      origin: 'health',
    }));
    const isValid = typeof validation === 'boolean' ? validation : validation.valid;
    const lastError = isValid
      ? null
      : sanitizeProviderErrorMessage(
          typeof validation === 'boolean'
            ? `${provider.name} rejected the API key`
            : validation.error,
        );

    const status: KeyStatus = isValid ? 'healthy' : 'invalid';

    if (isValid) {
      // A confirmed 200 clears the ladder: reset the consecutive-failure count
      // and the backoff window so the key is probed normally again.
      db.prepare(`
        UPDATE api_keys SET status = 'healthy', last_health_error = NULL,
               last_checked_at = datetime('now'), auth_failure_count = 0, auth_backoff_until_ms = NULL,
               transport_failure_count = 0, transport_streak_started_at_ms = NULL,
               transport_last_failure_at_ms = NULL
        WHERE id = ?
      `).run(keyId);
      return status;
    }

    // Confirmed 401/403: never auto-disable. Step up the ladder and back the
    // key off for 10m → 30m → 60m (capped) before the next probe, while leaving
    // enabled = 1 so a later recovery probe restores it to 'healthy' on its own.
    const count = (row.auth_failure_count ?? 0) + 1;
    db.prepare(`
      UPDATE api_keys SET status = 'invalid', last_health_error = ?,
             last_checked_at = datetime('now'), auth_failure_count = ?, auth_backoff_until_ms = ?,
             transport_failure_count = 0, transport_streak_started_at_ms = NULL,
             transport_last_failure_at_ms = NULL
      WHERE id = ?
    `).run(lastError, count, now() + authBackoffMsFor(count), keyId);

    providerLog(
      'warn',
      `[Health] Key ${keyId} (${row.platform}, base=${row.base_url ?? 'default'}) invalid: ${lastError} ` +
      `— backoff ${authBackoffMsFor(count) / 1000}s (failure #${count}; key stays enabled)`,
      { provider: row.platform, event: 'key_invalid' },
    );

    return status;
  } catch (err: any) {
    // Transport errors (DNS/timeout/TLS) — provider unreachable, not necessarily
    // a bad key. Do NOT step up the auth backoff ladder — that is reserved for
    // confirmed 401/403 (returned by validateKey as false).
    //
    // A single transport error must not demote the key: demoting here would take
    // every key on that provider out of rotation on one flaky DNS lookup. Record
    // the diagnostic and the timestamp; leave the verdict to a probe that
    // actually reached the provider. The streak tracker below is the ceiling —
    // an endpoint that stays gone is demoted to 'error' once it crosses the
    // count or span limit, so a dead key cannot stay "healthy" forever.
    // Include platform + base_url so a flapping CloudFront edge or DNS failure is
    // attributable to the responsible provider in one log read. The leading
    // "[Health] Key N (" prefix is preserved so the 12-hourly crash watchdog
    // (cron bff5ae167d28) that scrapes /tmp/freellmapi.log for these lines
    // continues to match unchanged.
    const lastError = sanitizeProviderErrorMessage(err?.message ?? err);
    // Row may be a stub without the new columns (older fixtures/paths): read the
    // persisted streak from the live row so a restart does not forget it.
    const streakRow = db.prepare(
      'SELECT transport_failure_count, transport_streak_started_at_ms, transport_last_failure_at_ms FROM api_keys WHERE id = ?',
    ).get(keyId) as
      | { transport_failure_count: number | null; transport_streak_started_at_ms: number | null; transport_last_failure_at_ms: number | null }
      | undefined;
    const streak = nextTransportStreak(
      streakRow == null
        ? undefined
        : {
            count: streakRow.transport_failure_count,
            startedAtMs: streakRow.transport_streak_started_at_ms,
            lastAtMs: streakRow.transport_last_failure_at_ms,
          },
      now(),
    );
    const demote = transportStreakExceeded(streak);
    const status: KeyStatus = demote ? 'error' : (row.status as KeyStatus);
    console.error(
      `[Health] Key ${keyId} (${row.platform}, base=${row.base_url ?? 'default'}) ` +
      `transport error: ${lastError} — status preserved as '${row.status}'` +
      (demote ? ` (streak ${streak.count} over ${Math.round((streak.lastAtMs - streak.startedAtMs) / 60000)}m — now 'error')` : ''),
    );
    if (demote) {
      db.prepare(`
        UPDATE api_keys SET status = 'error', last_health_error = ?,
               last_checked_at = datetime('now'),
               transport_failure_count = ?, transport_streak_started_at_ms = ?,
               transport_last_failure_at_ms = ?
        WHERE id = ?
      `).run(lastError, streak.count, streak.startedAtMs, streak.lastAtMs, keyId);
    } else {
      db.prepare(`
        UPDATE api_keys SET last_health_error = ?, last_checked_at = datetime('now'),
               transport_failure_count = ?, transport_streak_started_at_ms = ?,
               transport_last_failure_at_ms = ?
        WHERE id = ?
      `).run(lastError, streak.count, streak.startedAtMs, streak.lastAtMs, keyId);
    }
    return status;
  }
}

// ── Cooldown-probe validation (side-effect-free) ─────────────────────────────
// The cooldown-probe recovery job (services/cooldown-probe.ts) needs the same
// cheap validateKey call checkKeyHealth makes, WITHOUT any of its bookkeeping:
// no status writes, no last_checked_at, and above all no auth-backoff
// bookkeeping — probes run far more often than the 5-minute health pass, so
// letting them feed the ladder would back a genuinely-bad key off in a fraction
// of the wall-clock time the ladder promises. A probe is a question, never a
// verdict.

export type KeyProbeOutcome = 'valid' | 'invalid' | 'error';

export async function probeKeyValidity(keyId: number): Promise<KeyProbeOutcome> {
  try {
    const db = getDb();
    const row = db.prepare('SELECT * FROM api_keys WHERE id = ? AND enabled = 1').get(keyId) as any;
    if (!row) return 'error';

    const provider = resolveProvider(row.platform as Platform, row.base_url);
    if (!provider) return 'error';

    const apiKey = decrypt(row.encrypted_key, row.iv, row.auth_tag);
    // Same reasoning as checkKeyHealth: probe through the key's own proxy (#590).
    const validation = await withKeyProxy(decryptProxyUrl(row), () => provider.validateKey(apiKey, {
      platform: row.platform as Platform,
      keyId,
      quotaPoolKey: inferQuotaPoolKey(row.platform as Platform, null, row.base_url),
      endpoint: 'models',
      origin: 'probe',
    }));
    const isValid = typeof validation === 'boolean' ? validation : validation.valid;
    return isValid ? 'valid' : 'invalid';
  } catch {
    // Transport error (DNS/timeout/TLS): inconclusive, same as checkKeyHealth's
    // reasoning — evidence about the network, not the key.
    return 'error';
  }
}

/** True when `keyId` is still inside its 401/403 backoff window. Used by the
 *  single-key /check route so a manual probe does not hammer a cooling-down
 *  upstream (and does not advance the ladder). Side-effect-free. */
export function isKeyInAuthBackoff(keyId: number, now: () => number = Date.now): boolean {
  const row = getDb()
    .prepare('SELECT auth_backoff_until_ms FROM api_keys WHERE id = ?')
    .get(keyId) as { auth_backoff_until_ms: number | null } | undefined;
  return row?.auth_backoff_until_ms != null && now() < row.auth_backoff_until_ms;
}

/** Promote a key out of 'error' after it successfully served a live request.
 *
 * Serving traffic is stronger evidence than any probe, so a key stuck at 'error'
 * from an earlier transport blip should not have to wait for the next health pass
 * to become routable again. Deliberately narrow: 'invalid' means a provider
 * confirmed the credential is bad, and only a real validateKey pass clears that
 * status — but a request that just succeeded is stronger evidence than any probe,
 * so the auth-backoff ladder is always cleared here: the next health pass then
 * probes immediately and, if the key validates, brings it back to 'healthy'.
 */
export function markKeyHealthyFromRequest(keyId: number): void {
  try {
    getDb()
      .prepare(`
        UPDATE api_keys SET status = 'healthy', last_health_error = NULL,
               auth_failure_count = 0, auth_backoff_until_ms = NULL,
               transport_failure_count = 0, transport_streak_started_at_ms = NULL,
               transport_last_failure_at_ms = NULL
        WHERE id = ? AND status = 'error'
      `)
      .run(keyId);
    // Also clear the ladder for a key not parked at 'error' (e.g. one mid-backoff
    // at 'invalid' whose traffic just succeeded) so the next pass re-probes it.
    getDb()
      .prepare('UPDATE api_keys SET auth_failure_count = 0, auth_backoff_until_ms = NULL WHERE id = ? AND auth_failure_count != 0')
      .run(keyId);
    // A serving key is proof the endpoint is reachable again: clear any
    // in-progress transport streak so the next health pass starts clean.
    getDb()
      .prepare(`
        UPDATE api_keys SET transport_failure_count = 0, transport_streak_started_at_ms = NULL,
               transport_last_failure_at_ms = NULL
        WHERE id = ? AND transport_failure_count != 0
      `)
      .run(keyId);
  } catch {
    // Never let health bookkeeping break a request that already succeeded.
  }
}

// Overlap guard: the scheduled 5-minute pass and wake-recovery re-probes can
// coincide (or SIGCONT spam can queue several) — concurrent full passes
// multiply provider validate traffic and let two passes each advance the same
// genuinely-bad key's auth-backoff ladder, backing it off faster than the
// wall-clock ladder intends. A second caller joins the in-flight pass instead
// of starting another.
let checkAllInFlight: Promise<HealthPassResult> | null = null;

interface HealthKeyRow {
  id: number;
  platform: string;
  base_url: string | null;
  status: string;
  age_ms: number | null;
  auth_backoff_until_ms: number | null;
}

export interface HealthPassOptions {
  /** Probe every enabled key now: no recency skip, no per-provider spacing.
   *  Used by the dashboard's "check all" button and the post-wake re-probe,
   *  where the point is an immediate, complete picture. */
  force?: boolean;
  /** Test seams: injectable clock, sleep, probe and pool size, mirroring the
   *  cooldown-probe pass so a pacing test needs no real timers. */
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  check?: (keyId: number) => Promise<unknown>;
  concurrency?: number;
  minSpacingMs?: number;
}

export interface HealthPassResult {
  /** Keys probed this pass, in the order the pass started them. */
  checkedKeyIds: number[];
  /** Enabled keys left alone because they were validated recently or are inside
   *  their 401/403 backoff window. */
  skippedKeyIds: number[];
}

/** The provider a probe actually lands on: two openai-compat keys pointed at
 *  different base URLs are different hosts and need no spacing between them. */
function providerBucket(row: HealthKeyRow): string {
  return row.base_url ? `${row.platform}|${row.base_url}` : row.platform;
}

/**
 * Round-robin the queue across providers: one key from each provider, then the
 * next from each, and so on. Raw DB order is provider-clustered (keys are added
 * a provider at a time), which is what turned a fleet with 40 keys on one
 * provider into 40 back-to-back requests from one IP (#553). Exported for tests.
 */
export function interleaveByProvider<T>(rows: T[], bucketOf: (row: T) => string): T[] {
  const buckets = new Map<string, T[]>();
  for (const row of rows) {
    const key = bucketOf(row);
    const list = buckets.get(key);
    if (list) list.push(row);
    else buckets.set(key, [row]);
  }
  const lists = [...buckets.values()];
  const out: T[] = [];
  for (let i = 0; out.length < rows.length; i++) {
    for (const list of lists) {
      if (i < list.length) out.push(list[i]!);
    }
  }
  return out;
}

const realSleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

export function checkAllKeys(opts: HealthPassOptions = {}): Promise<HealthPassResult> {
  // A caller that arrives mid-pass joins it (including a forced one — the
  // in-flight pass is already probing, and stacking a second set of validates
  // on the same providers is the exact behaviour this guard exists to prevent).
  if (checkAllInFlight) return checkAllInFlight;
  checkAllInFlight = runHealthPass(opts).finally(() => {
    checkAllInFlight = null;
  });
  // Keep the degraded-mode state machine in step with the latest verdicts
  // (#904): a fleet-wide outage should flip the gateway into degraded mode
  // shortly after the pass that observed it, not after the next request.
  void checkAllInFlight.then(() => updateDegradationState());
  return checkAllInFlight;
}

async function runHealthPass(opts: HealthPassOptions): Promise<HealthPassResult> {
  const now = opts.now ?? Date.now;
  const sleep = opts.sleep ?? realSleep;
  const check = opts.check ?? checkKeyHealth;
  const db = getDb();

  // age_ms comes from the DB clock (last_checked_at is written as
  // datetime('now')); the injected `now` above only drives pacing and backoff
  // comparison. auth_backoff_until_ms is a real epoch-ms timestamp, so `now`
  // must be a real clock for backoff to be respected in production.
  const rows = db.prepare(`
    SELECT id, platform, base_url, status, auth_backoff_until_ms,
           CAST((julianday('now') - julianday(last_checked_at)) * 86400000 AS INTEGER) AS age_ms
    FROM api_keys WHERE enabled = 1
  `).all() as HealthKeyRow[];

  const skippedKeyIds: number[] = [];
  const due = rows.filter(row => {
    // A key inside its 401/403 backoff window is deliberately left alone, even on
    // a forced "check all now" pass: the ladder already decided when to re-probe
    // it, and probing early would defeat the backoff. Respecting it here also
    // stops a manual force from repeatedly hammering a rejected upstream.
    if (row.auth_backoff_until_ms != null && now() < row.auth_backoff_until_ms) {
      skippedKeyIds.push(row.id);
      return false;
    }
    if (opts.force) return true;
    // A key parked at 'error' is out of rotation until a probe says otherwise
    // (the router writes that status, and last_checked_at with it), so it is
    // never skipped — it is the one key whose verdict is worth re-asking for.
    if (row.status === 'error') return true;
    if (row.age_ms !== null && row.age_ms < RECENT_CHECK_SKIP_MS) {
      skippedKeyIds.push(row.id);
      return false;
    }
    return true;
  });

  const queue = interleaveByProvider(due, providerBucket);
  const perBucket = new Map<string, number>();
  for (const row of queue) {
    const bucket = providerBucket(row);
    perBucket.set(bucket, (perBucket.get(bucket) ?? 0) + 1);
  }
  const largestBucket = Math.max(0, ...perBucket.values());
  // Spacing shrinks rather than letting a big fleet run past the budget: the
  // provider with the most keys sets the pass length, so its gaps are what the
  // budget has to divide.
  const requestedSpacing = opts.minSpacingMs ?? getMinSpacingMs();
  const spacingMs = opts.force || largestBucket < 2
    ? 0
    : Math.min(requestedSpacing, Math.floor(HEALTH_PASS_TIME_BUDGET_MS / (largestBucket - 1)));

  console.log(
    `[Health] Checking ${queue.length} keys` +
    (skippedKeyIds.length > 0 ? ` (${skippedKeyIds.length} checked recently, skipped)` : '') +
    (spacingMs > 0 ? ` — ${spacingMs}ms between probes of the same provider` : '') + '...',
  );

  // Bounded worker pool rather than a sequential await. validateKey allows up
  // to 30s per key (some provider /models endpoints are genuinely that slow),
  // so a serial pass over a large key fleet can outlast the 5-minute interval
  // it is scheduled on and leave the dashboard showing stale statuses. The cap
  // keeps us from opening one socket per key against the same provider.
  const concurrency = opts.concurrency ?? getHealthCheckConcurrency();
  const nextAllowedAt = new Map<string, number>();
  const checkedKeyIds: number[] = [];
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    while (cursor < queue.length) {
      const key = queue[cursor++]!;
      if (spacingMs > 0) {
        // Reserve the slot BEFORE awaiting, so two workers that pick up keys on
        // the same provider queue behind each other instead of both waiting for
        // the same instant and firing together.
        const bucket = providerBucket(key);
        const slot = Math.max(nextAllowedAt.get(bucket) ?? 0, now());
        nextAllowedAt.set(bucket, slot + spacingMs);
        const wait = slot - now();
        if (wait > 0) await sleep(wait);
      }
      checkedKeyIds.push(key.id);
      try {
        await check(key.id);
      } catch (err) {
        // checkKeyHealth handles its own errors; this is a backstop so one
        // rejection cannot abandon the rest of the pass.
        console.error(`[Health] Key ${key.id} check threw:`, err);
      }
    }
  });
  await Promise.all(workers);

  console.log(`[Health] Check complete.`);
  return { checkedKeyIds, skippedKeyIds };
}

/** Delay until the next scheduled pass: the base interval ±20%, so restarts and
 *  co-deployed gateways don't stay phase-locked on the same providers. */
export function nextHealthCheckDelayMs(jitter: () => number = Math.random): number {
  return Math.round(CHECK_INTERVAL_MS * (1 + (jitter() * 2 - 1) * CHECK_INTERVAL_JITTER));
}

let cancelHealthCheck: (() => void) | null = null;
let healthCheckerRunning = false;

export function startHealthChecker(scheduler: Scheduler): void {
  if (healthCheckerRunning) return;
  healthCheckerRunning = true;
  console.log(
    `[Health] Starting health checker (every ~${CHECK_INTERVAL_MS / 1000}s ±${CHECK_INTERVAL_JITTER * 100}%)`,
  );
  // Self-rescheduling one-shot timers rather than a fixed interval: each pass
  // picks its own jittered delay (see nextHealthCheckDelayMs), and the next one
  // is only armed once the current pass has finished.
  const scheduleNext = (): void => {
    cancelHealthCheck = scheduler.after(nextHealthCheckDelayMs(), async () => {
      try {
        await checkAllKeys();
      } catch (err) {
        console.error('[Health] Check failed:', err);
      }
      if (healthCheckerRunning) scheduleNext();
    });
  };
  scheduleNext();
}

export function stopHealthChecker(): void {
  healthCheckerRunning = false;
  if (cancelHealthCheck) {
    cancelHealthCheck();
    cancelHealthCheck = null;
  }
}
