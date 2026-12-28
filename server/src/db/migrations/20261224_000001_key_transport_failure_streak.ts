// Migration: consecutive transport-failure streak tracking for API keys
// Created: 2026-12-24
//
// DOWN: reversible — drops the three streak columns.

import type { Db } from '../types.js';

function hasColumn(db: Db, table: string, column: string): boolean {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
  return columns.some((candidate) => candidate.name === column);
}

// Transport errors (DNS / timeout / TLS) say nothing about the credential, so a
// single failure must not demote a key. But an endpoint that is gone entirely
// would otherwise stay 'healthy' forever: the 5-minute health pass is its only
// probe, and it records the diagnostic without ever changing the verdict.
//
// Track the streak on the row: how many consecutive transport failures, when
// the streak started (span), and when the last one happened (gap). The checker
// demotes to 'error' once the streak crosses the count or span limit, and a
// successful probe or live request clears the counters.
//
// The state lives on the api_keys row (not in memory) so a gateway restart does
// not forget an in-progress streak.
export function up(db: Db): void {
  if (!hasColumn(db, 'api_keys', 'transport_failure_count')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN transport_failure_count INTEGER NOT NULL DEFAULT 0').run();
  }
  if (!hasColumn(db, 'api_keys', 'transport_streak_started_at_ms')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN transport_streak_started_at_ms INTEGER').run();
  }
  if (!hasColumn(db, 'api_keys', 'transport_last_failure_at_ms')) {
    db.prepare('ALTER TABLE api_keys ADD COLUMN transport_last_failure_at_ms INTEGER').run();
  }
}

export function down(db: Db): void {
  if (hasColumn(db, 'api_keys', 'transport_last_failure_at_ms')) {
    db.prepare('ALTER TABLE api_keys DROP COLUMN transport_last_failure_at_ms').run();
  }
  if (hasColumn(db, 'api_keys', 'transport_streak_started_at_ms')) {
    db.prepare('ALTER TABLE api_keys DROP COLUMN transport_streak_started_at_ms').run();
  }
  if (hasColumn(db, 'api_keys', 'transport_failure_count')) {
    db.prepare('ALTER TABLE api_keys DROP COLUMN transport_failure_count').run();
  }
}
