import type { Db } from '../db/types.js';
import { AGENTROUTER_BASE_URL } from '../lib/responses-upstream.js';
import { discoverEndpointModels, ModelDiscoveryError, type DiscoveredModel } from './model-discovery.js';
import { ensureModelInProfiles } from './profile-models.js';
import { customModelSeed } from './custom-model-seed.js';
import { decrypt } from '../lib/crypto.js';

// ── AgentRouter built-in platform: model discovery + registration (che.24) ──
//
// The built-in 'agentrouter' platform (fixed base URL https://agentrouter.org/v1,
// key-only onboarding) serves its models ONLY through the upstream Responses API
// and gates every endpoint on a claude-cli User-Agent — including /v1/models.
// So its models cannot ride the generic custom-endpoint paths:
//   - custom-model-sync only iterates 'custom' endpoints, and
//   - even where it could run, AgentRouter's /v1/models answers 401/403 to a
//     non-claude-cli UA, so discovery needs the UA built in.
//
// Its catalog rotates without notice, so rows are written with
// source='model_discovery' like operator-registered custom endpoint models,
// NEVER shipped as migration/catalog rows (the V25 baseline in
// db/migrations/20260101_000000_legacy_baseline.ts is explicit that
// upstream-model catalog data is not seeded in code), so catalog-sync's
// "unknown platform row → source='catalog' → delete when absent" GC does not
// apply (see services/catalog-sync.ts, which gates on hasProvider AND the
// platform's catalog entries).

/** Result of one discovery/registration pass. */
export interface AgentRouterModelSyncResult {
  keyId: number;
  added: number;
  alreadyRegistered: number;
  /** Catalog rows auto-disabled because upstream dropped the id (roster rotation). */
  disabled: number;
  /** Rows re-enabled because a previously auto-disabled id reappeared upstream. */
  restored: number;
  models: Array<{ id: string; displayName: string }>;
}

/** settings key holding the JSON array of model_ids the sync itself disabled.
 *  Only ids on this list are eligible for auto-restore — a row the OPERATOR
 *  disabled by hand is never re-enabled by an automated pass. */
const AUTO_DISABLED_SETTINGS_KEY = 'agentrouter_auto_disabled';

function readAutoDisabled(db: Db): Set<string> {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(AUTO_DISABLED_SETTINGS_KEY) as { value: string } | undefined;
  if (!row) return new Set();
  try {
    const parsed = JSON.parse(row.value);
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function writeAutoDisabled(db: Db, ids: Set<string>): void {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(AUTO_DISABLED_SETTINGS_KEY, JSON.stringify([...ids].sort()));
}

/**
 * Discover AgentRouter's live /v1/models with the caller's key (the claude-cli
 * UA is applied by discoverEndpointModels) and register every row against the
 * platform's stored key. Idempotent: existing rows keep their ranks/toggles and
 * are re-bound to the freshest credential; new rows seed at the catalog median
 * (#488), stay directly callable (models.enabled=1) but appear DISABLED in the
 * default chain and in auto-including profiles — the operator opts a model into
 * a chain explicitly, an automated pass never does.
 *
 * The platform rotates its roster without notice (2026-11-28: every id replaced
 * overnight), so the pass also reconciles removals: catalog rows whose id is no
 * longer served upstream are auto-disabled (chains skip them via the models
 * JOIN), and rows the sync itself disabled are restored if the id comes back.
 * Roster filtering is deliberately NOT done against a hardcoded id set — the
 * upstream catalog is the source of truth.
 */
export async function discoverAndRegisterAgentRouterModels(db: Db, keyId?: number, includeAutoProfiles = false): Promise<AgentRouterModelSyncResult> {
  const keyRow = db.prepare(
    `SELECT id, encrypted_key, iv, auth_tag FROM api_keys
      WHERE platform = 'agentrouter' AND enabled = 1 ${keyId === undefined ? '' : 'AND id = ?'}
      ORDER BY id LIMIT 1`,
  ).get(...(keyId === undefined ? [] : [keyId])) as { id: number; encrypted_key: string; iv: string; auth_tag: string } | undefined;
  if (!keyRow) {
    throw Object.assign(new Error('Add an enabled AgentRouter API key first'), { status: 400 });
  }

  const apiKey = decrypt(keyRow.encrypted_key, keyRow.iv, keyRow.auth_tag);

  let discovered: DiscoveredModel[];
  try {
    discovered = await discoverEndpointModels(AGENTROUTER_BASE_URL, apiKey);
  } catch (err) {
    // Discovery fetches the Operator's own credential against the Operator's
    // own fixed endpoint — a relayed failure is an upstream/operator problem,
    // not this dashboard session's auth. Same convention as
    // /api/keys/custom/discover-models.
    if (err instanceof ModelDiscoveryError) throw err;
    throw new ModelDiscoveryError(502, `AgentRouter model discovery failed: ${(err as Error)?.message ?? 'unknown error'}`);
  }

  // The upstream catalog is the whole roster — every id it serves is
  // Responses-capable (the platform 400s chat/completions for all of them),
  // so there is no per-id wire filter here. An empty list is treated as an
  // upstream malfunction rather than "delete everything": refuse the pass so
  // the reconcile below never sees a zero-id roster.
  const sorted = [...discovered].sort((a, b) => a.id.localeCompare(b.id));
  if (sorted.length === 0) {
    throw new ModelDiscoveryError(502, 'AgentRouter returned an empty model list');
  }
  const seed = customModelSeed(db);

  const models: Array<{ id: string; displayName: string }> = [];
  let added = 0;
  let alreadyRegistered = 0;
  let disabled = 0;
  let restored = 0;

  db.transaction(() => {
    for (const model of sorted) {
      const existing = db.prepare(
        "SELECT id FROM models WHERE platform = 'agentrouter' AND model_id = ?",
      ).get(model.id) as { id: number } | undefined;
      if (existing) alreadyRegistered += 1;

      db.prepare(`
        INSERT INTO models
          (platform, model_id, display_name, intelligence_rank, speed_rank, size_label,
           rpm_limit, rpd_limit, tpm_limit, tpd_limit, monthly_token_budget, context_window,
           enabled, key_id, supports_tools, supports_vision, source, endpoint_scope)
        VALUES ('agentrouter', @modelId, @displayName, @intelligenceRank, @speedRank, @sizeLabel,
           NULL, NULL, NULL, NULL, '', @contextWindow, @enabled, @keyId, 1, 0, 'model_discovery', '')
        ON CONFLICT(platform, model_id, endpoint_scope) DO UPDATE SET
          display_name = excluded.display_name,
          key_id = excluded.key_id,
          context_window = COALESCE(models.context_window, excluded.context_window)
      `).run({
        enabled: existing ? 0 : 1,
        modelId: model.id,
        displayName: model.id,
        keyId: keyRow.id,
        contextWindow: model.contextWindow ?? null,
        intelligenceRank: seed.intelligenceRank,
        speedRank: seed.speedRank,
        sizeLabel: seed.sizeLabel,
      });

      const row = db.prepare(
        "SELECT id, display_name FROM models WHERE platform = 'agentrouter' AND model_id = ?",
      ).get(model.id) as { id: number; display_name: string };

      // Keep the models visible without silently putting a paid upstream on an
      // active chain. ensureModelInProfiles copies this disabled state; only
      // the operator's later explicit chain edit enables the model.
      const inChain = db.prepare('SELECT 1 FROM fallback_config WHERE model_db_id = ?').get(row.id);
      if (!inChain) {
        const max = db.prepare('SELECT COALESCE(MAX(priority), 0) AS m FROM fallback_config').get() as { m: number };
        db.prepare('INSERT INTO fallback_config (model_db_id, priority, enabled) VALUES (?, ?, 0)').run(row.id, max.m + 1);
      }
      if (includeAutoProfiles) ensureModelInProfiles(db, row.id);

      models.push({ id: model.id, displayName: row.display_name });
      if (!existing) added += 1;
    }

    // ── Roster reconcile: auto-disable vanished ids, restore reappeared ones ──
    // The sync flips only rows it disabled itself (tracked in settings); an
    // operator's manual disable is never undone by an automated pass.
    const discoveredIds = new Set(sorted.map(m => m.id));
    const autoDisabled = readAutoDisabled(db);
    const catalogRows = db.prepare(
      "SELECT id, model_id, enabled FROM models WHERE platform = 'agentrouter'",
    ).all() as Array<{ id: number; model_id: string; enabled: number }>;
    for (const row of catalogRows) {
      if (!discoveredIds.has(row.model_id)) {
        if (row.enabled === 1) {
          db.prepare('UPDATE models SET enabled = 0 WHERE id = ?').run(row.id);
          autoDisabled.add(row.model_id);
          disabled += 1;
        }
      } else if (autoDisabled.has(row.model_id)) {
        if (row.enabled === 0) {
          db.prepare('UPDATE models SET enabled = 1 WHERE id = ?').run(row.id);
          restored += 1;
        }
        autoDisabled.delete(row.model_id);
      }
    }
    writeAutoDisabled(db, autoDisabled);
  })();

  return { keyId: keyRow.id, added, alreadyRegistered, disabled, restored, models };
}
