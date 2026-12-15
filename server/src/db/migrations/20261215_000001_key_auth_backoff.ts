import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

// Persistent consecutive 401/403 backoff for an API key.
//
// The health checker used to count consecutive confirmed 401/403 rejections in
// memory and auto-disable a key after three of them (`UPDATE api_keys SET
// enabled = 0`). Transient upstreams like Radeon occasionally reject a valid
// credential three times in a row, which permanently benched a perfectly good
// key until an operator intervened. Backoff replaces auto-disable: a key is
// left enabled and marked 'invalid' for a laddered cooldown (10m → 30m → 60m),
// then re-probed; on the first 200 it recovers to 'healthy' on its own.
//
// The state lives on the api_keys row (not in memory) so a gateway restart does
// not forget where a key is in its ladder, and so the scheduled health pass can
// skip a cooling-down key with a single WHERE clause instead of a scan.
export function up(db: Db): void {
  if (!hasColumn(db, 'api_keys', 'auth_failure_count')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN auth_failure_count INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!hasColumn(db, 'api_keys', 'auth_backoff_until_ms')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN auth_backoff_until_ms INTEGER').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'api_keys', 'auth_backoff_until_ms')) {
    db.prepare('ALTER TABLE api_keys DROP COLUMN auth_backoff_until_ms').run();
  }
  if (hasColumn(db, 'api_keys', 'auth_failure_count')) {
    db.prepare('ALTER TABLE api_keys DROP COLUMN auth_failure_count').run();
  }
}
