import type { Db } from '../types.js';

export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS compression_message_ledger (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      model TEXT NOT NULL,
      source_count INTEGER NOT NULL,
      slots_json TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      updated_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_compression_message_ledger_session
      ON compression_message_ledger(session_key, model, updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_compression_message_ledger_expires
      ON compression_message_ledger(expires_at_ms);
  `);
}

export function down(db: Db): void {
  db.exec('DROP TABLE IF EXISTS compression_message_ledger');
}
