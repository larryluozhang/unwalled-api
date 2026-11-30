import type { Db } from '../db/types.js';
import type { Scheduler } from '../lib/scheduler.js';
import { discoverAndRegisterAgentRouterModels } from './agentrouter-models.js';

// ── Scheduled AgentRouter roster sync (che.40) ───────────────────────────────
//
// AgentRouter rotates its model roster without notice (2026-11-28: every id
// replaced overnight; the hardcoded wire whitelist stranded the whole platform
// for days). This runs the same discovery/registration pass as the dashboard's
// manual sync on a schedule: new ids are registered (directly callable, never
// auto-chained), vanished ids are auto-disabled, self-disabled ids are
// restored on reappearance. One failing pass is logged and skipped — a dead
// upstream must not hold the schedule hostage.

/** Default: every 6 hours — the roster rotates in days, so this bounds
 *  staleness to hours without hammering the upstream. */
const DEFAULT_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Interval in ms from `AGENTROUTER_MODEL_SYNC_INTERVAL_MS`; 0 disables the
 *  pass, anything unset or malformed falls back to the 6-hour default. */
export function agentRouterModelSyncIntervalMs(): number {
  const raw = process.env.AGENTROUTER_MODEL_SYNC_INTERVAL_MS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_SYNC_INTERVAL_MS;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms >= 0 ? ms : DEFAULT_SYNC_INTERVAL_MS;
}

async function tick(db: Db): Promise<void> {
  try {
    const r = await discoverAndRegisterAgentRouterModels(db);
    if (r.added > 0 || r.disabled > 0 || r.restored > 0) {
      console.log(`[agentrouter-sync] roster changed: +${r.added} new, -${r.disabled} vanished, +${r.restored} restored`);
    }
  } catch (err: any) {
    const message = err?.message ?? String(err);
    // No onboarded key is a steady state for installs that never added
    // AgentRouter — stay quiet about it, log everything else.
    if (!/Add an enabled AgentRouter API key first/.test(message)) {
      console.error(`[agentrouter-sync] ${message}`);
    }
  }
}

/** Register the pass on the server's scheduler; runs once at startup so a
 *  restart picks up roster changes immediately. Returns null when the
 *  interval is configured to 0 (disabled). */
export function startAgentRouterModelSync(db: Db, scheduler: Scheduler): (() => void) | null {
  const intervalMs = agentRouterModelSyncIntervalMs();
  if (intervalMs <= 0) return null;
  void tick(db);
  return scheduler.every(intervalMs, () => tick(db), { name: 'agentrouter-model-sync' });
}
