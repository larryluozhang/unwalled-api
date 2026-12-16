import type { Db } from '../types.js';

// Compression CCR archive (che.54): stores the original text of tool outputs
// that lossy engines (toolfilter, read-lifecycle) remove, so a client that
// configured the gateway's /mcp surface can call `compression_retrieve` to
// recover the full output from a `ccr:<hash>` placeholder.
//
// Rows are TTL-expired (default 24h) on write; the archive service prunes
// before each insert to keep the table bounded. Content is truncated at the
// service layer (256KB) before insert, so this table never carries unbounded
// blobs.
export function up(db: Db): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS compression_archive (
      id TEXT PRIMARY KEY,
      content_hash TEXT NOT NULL UNIQUE,
      session_key TEXT,
      original_chars INTEGER NOT NULL,
      original_text TEXT NOT NULL,
      created_at_ms INTEGER NOT NULL,
      expires_at_ms INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_compression_archive_hash ON compression_archive(content_hash);
    CREATE INDEX IF NOT EXISTS idx_compression_archive_expires ON compression_archive(expires_at_ms);
  `);
}

export function down(db: Db): void {
  db.exec(`
    DROP TABLE IF EXISTS compression_archive;
  `);
}
