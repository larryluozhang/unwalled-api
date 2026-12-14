import type { Db } from '../types.js';

// How an API key asks its upstream to stream (che.49).
//
// che.48 stored this on the platform and per-model rows. Live operations
// showed the broken relay is really a per-key property: one AgentRouter key
// backs all of gemini-4-carbon and gemini-4-neon, and that roster's SSE is
// broken wholesale. So the setting folds down to the api_keys row, matching
// Magpie's per-provider StreamOff. The model pin kept here is this repo's
// additive override for the operator who needs to switch a single model while
// the key keeps streaming.
//
// '' = follow the model/key default (see lib/upstream-stream-mode.ts), 'ask' |
// 'whole' pins this row. Recorded on the key row so an operator edit survives
// catalog syncs.
export function up(db: Db): void {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('api_keys') WHERE name='stream_mode'").get();
  if (!has) db.exec("ALTER TABLE api_keys ADD COLUMN stream_mode TEXT NOT NULL DEFAULT ''");
  const setting = db.prepare("SELECT value FROM settings WHERE key = 'agentrouter_stream_mode'").get() as
    | { value: string }
    | undefined;
  if (setting?.value === 'whole') {
    db.prepare("UPDATE api_keys SET stream_mode = 'whole' WHERE platform = 'agentrouter'").run();
  }
  db.prepare("DELETE FROM settings WHERE key = 'agentrouter_stream_mode'").run();
}

export function down(db: Db): void {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('api_keys') WHERE name='stream_mode'").get();
  if (has) {
    const rows = db
      .prepare("SELECT stream_mode FROM api_keys WHERE platform = 'agentrouter'")
      .all() as { stream_mode: string }[];
    const value = rows.some(r => r.stream_mode === 'whole') ? 'whole' : 'ask';
    db.prepare(
      "INSERT OR REPLACE INTO settings (key, value) VALUES ('agentrouter_stream_mode', ?)",
    ).run(value);
    db.exec('ALTER TABLE api_keys DROP COLUMN stream_mode');
  }
}
