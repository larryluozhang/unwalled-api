import type { Db } from '../types.js';

// Which upstream wire a model speaks on its platform (che.46).
//
// The AgentRouter roster split into two families (live-verified 2026-12-09):
// gpt-6.x answers only on /v1/responses (chat is a hard 400 asking for it),
// while gemini-4-* answers only on /v1/chat/completions (responses answers
// "503 … 无可用渠道" — no channel on that wire). The platform guard that sent
// the whole platform to Responses bucketed the second family as dead.
//
// '' = follow the platform default (see lib/upstream-api.ts); 'chat' or
// 'responses' pins one wire for this row. Operator-editable from the model
// page, recorded as a model override so a catalog sync cannot undo it.
export function up(db: Db): void {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='upstream_api'").get();
  if (!has) db.exec("ALTER TABLE models ADD COLUMN upstream_api TEXT NOT NULL DEFAULT ''");
}

export function down(db: Db): void {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='upstream_api'").get();
  if (has) db.exec('ALTER TABLE models DROP COLUMN upstream_api');
}
