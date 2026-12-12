import type { Db } from '../types.js';

// How a model asks its upstream to stream (che.48).
//
// Some relay upstreams answer stream:true with a 200 whose SSE body is just
// `data: [DONE]` — zero content chunks — while the same request with
// stream:false answers normally. Whole mode asks upstream in one piece and
// replays the result as chunks. The platform-wide setting covers a roster
// whose streaming is broken everywhere; this row covers the relays that broke
// while the platform's other models still stream.
//
// One value, like models.upstream_api (che.46): '' = follow the platform
// default (see lib/stream-mode.ts), 'ask' | 'whole' pins this row. Recorded as
// a model override so a catalog sync cannot undo it.
export function up(db: Db): void {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='stream_mode'").get();
  if (!has) db.exec("ALTER TABLE models ADD COLUMN stream_mode TEXT NOT NULL DEFAULT ''");
}

export function down(db: Db): void {
  const has = db.prepare("SELECT 1 FROM pragma_table_info('models') WHERE name='stream_mode'").get();
  if (has) db.exec('ALTER TABLE models DROP COLUMN stream_mode');
}
