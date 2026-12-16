import type { Db } from '../types.js';

// Per-request compression statistics (che.54). The in-memory aggregate
// (services/compression/stats.ts) only tracks running totals and cannot be
// queried retroactively. This table records each compression pass so a
// dashboard / operator can audit cost-benefit, archived recoveries, and why
// each engine was discarded.
//
// `discard_reasons` is a JSON string: an object mapping engine-id to the
// reason it was not applied ('fidelity' | 'inflation' | 'exception' |
// 'disabled' | 'unchanged'), absent for engines that ran.
export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS compression_request_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT,
      session_key TEXT,
      mode TEXT NOT NULL,
      original_chars INTEGER NOT NULL,
      compressed_chars INTEGER NOT NULL,
      archived_count INTEGER NOT NULL DEFAULT 0,
      archived_chars INTEGER NOT NULL DEFAULT 0,
      duration_ms INTEGER NOT NULL DEFAULT 0,
      discard_reasons TEXT,
      created_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_compression_request_stats_created
      ON compression_request_stats(created_at_ms);
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP TABLE IF EXISTS compression_request_stats;
  `);
}
