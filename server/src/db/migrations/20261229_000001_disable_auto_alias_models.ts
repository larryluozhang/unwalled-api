// Migration: disable `:auto` alias model rows that duplicate a base sibling.
// Created: 2026-12-29
//
// DOWN: reversible — re-enables exactly the rows up() disabled.
//
// WHY: ModelScope upstream `/v1/models` lists the same model twice — the base
// name and a `:auto`-suffixed alias (its provider selector); both draw from the
// same account-level ModelScope quota pool. The audit had registered the `:auto`
// forms as separate models (modelscope :auto rows, registered 2026-12-24). Those
// duplicate rows were enabled and could sit in the same fallback/profile chain as
// their base sibling, so the same model could be named twice in one sequence, and
// the audit kept probing each `:auto` candidate again every run (double quota).
//
// Disabling the `:auto` row when a base-name sibling exists is safe: router chain
// queries (services/router.ts getActiveChain/getChainByProfileName/
// getChainByGlobalSort) all `JOIN models ... AND m.enabled = 1`, so an enabled=0
// model is dropped from fallback_config and profile_models chains entirely. Only
// a `:auto` row WITHOUT a base sibling (e.g. `Qwen/Qwen4-35B-A3B:auto`,
// `Qwen/Qwen3.8-Flash-Next:auto`) stays enabled — it is the only route to that
// model. Scoped to platform='modelscope' — the only platform that emits `:auto`
// model ids (verified across the codebase: no other provider generates the
// suffix) — so a future `:auto` on another platform is never touched.
//
// Idempotent: rerunning finds the rows already disabled (enabled=0), so the
// UPDATE affects nothing.

import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    UPDATE models
       SET enabled = 0
     WHERE enabled = 1
       AND platform = 'modelscope'
       AND model_id LIKE '%:auto'
       AND EXISTS (
         SELECT 1
           FROM models base
          WHERE base.platform = models.platform
            AND base.model_id = substr(models.model_id, 1, length(models.model_id) - length(':auto'))
       )
  `);
}

export function down(db: Db): void {
  db.exec(`
    UPDATE models
       SET enabled = 1
     WHERE platform = 'modelscope'
       AND model_id LIKE '%:auto'
       AND EXISTS (
         SELECT 1
           FROM models base
          WHERE base.platform = models.platform
            AND base.model_id = substr(models.model_id, 1, length(models.model_id) - length(':auto'))
       )
  `);
}
