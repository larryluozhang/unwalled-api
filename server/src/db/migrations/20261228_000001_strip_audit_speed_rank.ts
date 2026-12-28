// Migration: strip audit-written speedRank keys out of model_overrides.
// Created: 2026-12-28
//
// DOWN: best-effort inverse — re-stamps the removed keys from the
// che_model_audit evidence up() used to decide ownership (see down() below).
// The deleted evidence itself is audit history, so a rolled-back install gets
// the same keys back; rows whose evidence was pruned stay cleaned.
//
// WHY: che/model-audit.ts ranked every ok-probed model and wrote the rank
// through mergeOverride → model_overrides.speedRank. Two consequences:
//   1. writeObservedSpeedRanks (router.ts, #619) skips ANY model that has a
//      speedRank override key, so one daily audit pass pinned ~every catalog
//      model against the observed-speed writeback — the feature was dead for
//      all of them.
//   2. Custom models in production carry source='user', so the audit's
//      isCustom check missed them and stamped overrides onto
//      platform='custom' rows too.
// The audit now writes models.speed_rank directly; this migration removes the
// stale pin keys so the writeback can do its job again. A speedRank key that
// cannot be proven audit-written (no matching 'speed_ranked' audit row) is
// KEPT — it may be a user's dashboard override, and user choices win.
//
// Ownership test, per row:
//   - platform = 'custom'  → every speedRank there is audit-written (the
//     dashboard does not expose rank editing for custom models and the audit
//     wrote them; verified in prod 2026-12-28: 6 rows, all kimi, all 10-25).
//   - otherwise            → audit-owned only when che_model_audit has a
//     category='speed_ranked' row for the same (platform, model_id) whose
//     detail carries the SAME rank (detail is 'rank=<n> @ <ms>ms').
//
// Rows that keep other keys survive with the key removed; rows left with no
// keys at all are deleted outright, so modelsWithOverriddenField stops
// reporting them. Idempotent: rerunning finds nothing to do.

import type { Db } from '../types.js';

export function up(db: Db): void {
  const hasOverrides = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_overrides'")
    .get();
  if (!hasOverrides) return;

  // Fresh/test DBs may never have run the audit and so have no
  // che_model_audit table: without it no non-custom key is provable, so only
  // the always-audit-owned custom rows are stripped.
  const hasAuditTable = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'che_model_audit'")
    .get();
  const auditRankOwned = hasAuditTable
    ? db.prepare(`
        SELECT COUNT(*) AS n
          FROM che_model_audit
         WHERE platform = ? AND model_id = ? AND category = 'speed_ranked' AND detail LIKE ?
      `)
    : null;

  const rows = db
    .prepare('SELECT platform, model_id, overrides_json FROM model_overrides')
    .all() as Array<{ platform: string; model_id: string; overrides_json: string }>;
  const rewrite = db.prepare(
    "UPDATE model_overrides SET overrides_json = ? WHERE platform = ? AND model_id = ?",
  );
  const removeRow = db.prepare(
    'DELETE FROM model_overrides WHERE platform = ? AND model_id = ?',
  );

  for (const row of rows) {
    let overrides: Record<string, unknown>;
    try {
      overrides = JSON.parse(row.overrides_json) as Record<string, unknown>;
    } catch {
      continue; // unreadable JSON is not ours to guess at
    }
    if (overrides.speedRank === undefined) continue;

    const auditOwned = row.platform === 'custom'
      ? true
      : (() => {
        if (!auditRankOwned) return false;
        const detail = `rank=${overrides.speedRank} @%`;
        return (auditRankOwned.get(row.platform, row.model_id, detail) as { n: number }).n > 0;
      })();
    if (!auditOwned) continue;

    delete overrides.speedRank;
    if (Object.keys(overrides).length === 0) {
      removeRow.run(row.platform, row.model_id);
    } else {
      rewrite.run(JSON.stringify(overrides), row.platform, row.model_id);
    }
  }
}

export function down(db: Db): void {
  // Best-effort inverse: re-stamp the speedRank keys this migration's up()
  // removed, from the same che_model_audit 'speed_ranked' evidence up() used
  // to decide ownership. The audit now writes models.speed_rank directly, so a
  // rolled-back install simply returns to the old audit-pins-override regime;
  // nothing else about the data changes. Rows whose evidence is gone (audit
  // rows pruned) cannot be reconstructed — that residue stays cleaned.
  const hasOverrides = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'model_overrides'")
    .get();
  if (!hasOverrides) return;
  const hasAuditTable = !!db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'che_model_audit'")
    .get();
  if (!hasAuditTable) return;

  // Newest proven rank per (platform, model_id).
  const evidence = db.prepare(`
    SELECT platform, model_id, detail
      FROM che_model_audit
     WHERE category = 'speed_ranked' AND detail LIKE 'rank=%'
     ORDER BY run_at ASC
  `).all() as Array<{ platform: string; model_id: string; detail: string }>;
  const upsert = db.prepare(`
    INSERT INTO model_overrides (platform, model_id, overrides_json, updated_at)
    VALUES (?, ?, ?, datetime('now'))
    ON CONFLICT(platform, model_id)
    DO UPDATE SET overrides_json = excluded.overrides_json, updated_at = excluded.updated_at
  `);

  for (const row of evidence) {
    const rank = /^rank=(\d+) @/.exec(row.detail)?.[1];
    if (rank === undefined) continue;
    let overrides: Record<string, unknown> = {};
    try {
      overrides = JSON.parse((db.prepare('SELECT overrides_json FROM model_overrides WHERE platform = ? AND model_id = ?')
        .get(row.platform, row.model_id) as { overrides_json: string } | undefined)?.overrides_json ?? '{}') as Record<string, unknown>;
    } catch {
      overrides = {};
    }
    overrides.speedRank = Number(rank);
    upsert.run(row.platform, row.model_id, JSON.stringify(overrides));
  }
}
