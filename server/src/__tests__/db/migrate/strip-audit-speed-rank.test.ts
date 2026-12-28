import Database from 'better-sqlite3';
import { describe, expect, it } from 'vitest';
import { up } from '../../../db/migrations/20261228_000001_strip_audit_speed_rank.js';

// 2026-12-28: the daily audit used to stamp speed_rank through
// model_overrides. This migration strips those audit-written keys so the
// observed-speed writeback (#619) stops being pinned for ~every catalog model,
// and clears the overrides the audit wrongly wrote for platform='custom' rows
// (custom models carry source='user', so the old isCustom check missed them).
// The ownership test deliberately mirrors production: a non-custom speedRank
// key is only removed when che_model_audit shows a matching 'speed_ranked'
// row; anything unprovable is treated as a user override and kept.

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE model_overrides (
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      overrides_json TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
    CREATE TABLE che_model_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_at TEXT NOT NULL,
      platform TEXT NOT NULL,
      model_id TEXT NOT NULL,
      category TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      latency_ms INTEGER
    );
  `);
  return db;
}

function seedOverride(db: Database.Database, platform: string, modelId: string, json: string): void {
  db.prepare('INSERT INTO model_overrides (platform, model_id, overrides_json) VALUES (?, ?, ?)')
    .run(platform, modelId, json);
}

function seedAuditRank(db: Database.Database, platform: string, modelId: string, rank: number): void {
  db.prepare(
    "INSERT INTO che_model_audit (run_at, platform, model_id, category, detail) VALUES ('2026-12-25T00:00:00.000Z', ?, ?, 'speed_ranked', ?)"
  ).run(platform, modelId, `rank=${rank} @ 1000ms`);
}

function overridesOf(db: Database.Database, platform: string, modelId: string): string | null {
  const row = db.prepare('SELECT overrides_json FROM model_overrides WHERE platform = ? AND model_id = ?')
    .get(platform, modelId) as { overrides_json: string } | undefined;
  return row?.overrides_json ?? null;
}

describe('20261228_000001_strip_audit_speed_rank migration', () => {
  it('strips speedRank from every platform=custom override (all audit-written)', () => {
    const db = makeDb();
    seedOverride(db, 'custom', 'k3', '{"speedRank":2}');
    seedOverride(db, 'custom', 'kimi-for-coding', '{"speedRank":5,"rpmLimit":30}');
    up(db);
    // {} row is deleted outright.
    expect(overridesOf(db, 'custom', 'k3')).toBeNull();
    // Kept, with the speedRank key removed.
    expect(overridesOf(db, 'custom', 'kimi-for-coding')).toBe('{"rpmLimit":30}');
  });

  it('removes a non-custom speedRank only when a matching speed_ranked audit row exists', () => {
    const db = makeDb();
    // groq/glm: audit wrote rank=79 → provable, stripped.
    seedAuditRank(db, 'groq', 'glm-5.3-flash', 79);
    seedOverride(db, 'groq', 'glm-5.3-flash', '{"speedRank":79}');
    // groq/shared: audit wrote rank=3 but a stale override says 77 → mismatch,
    // not provably audit-written → kept (could be a user override).
    seedAuditRank(db, 'groq', 'shared', 3);
    seedOverride(db, 'groq', 'shared', '{"speedRank":77}');
    up(db);
    expect(overridesOf(db, 'groq', 'glm-5.3-flash')).toBeNull();
    expect(overridesOf(db, 'groq', 'shared')).toBe('{"speedRank":77}');
  });

  it('leaves an audit-unprovable non-custom speedRank alone (no che_model_audit table or row)', () => {
    const db = makeDb();
    // No matching audit row at all.
    seedOverride(db, 'groq', 'unknown', '{"speedRank":42}');
    up(db);
    expect(overridesOf(db, 'groq', 'unknown')).toBe('{"speedRank":42}');

    // A database that never ran the audit has no che_model_audit table.
    const bare = new Database(':memory:');
    bare.exec('CREATE TABLE model_overrides (platform TEXT NOT NULL, model_id TEXT NOT NULL, overrides_json TEXT NOT NULL, updated_at TEXT)');
    bare.prepare("INSERT INTO model_overrides (platform, model_id, overrides_json) VALUES ('groq', 'x', '{\"speedRank\":5}')").run();
    up(bare);
    expect(overridesOf(bare, 'groq', 'x')).toBe('{"speedRank":5}');
  });

  it('keeps a non-speedRank-only override with the key removed and other keys intact', () => {
    const db = makeDb();
    seedAuditRank(db, 'mistral', 'm', 8);
    seedOverride(db, 'mistral', 'm', '{"speedRank":8,"enabled":false}');
    up(db);
    expect(overridesOf(db, 'mistral', 'm')).toBe('{"enabled":false}');
  });

  it('is idempotent — a second pass changes nothing', () => {
    const db = makeDb();
    seedAuditRank(db, 'groq', 'g', 1);
    seedOverride(db, 'groq', 'g', '{"speedRank":1}');
    up(db);
    up(db);
    expect(overridesOf(db, 'groq', 'g')).toBeNull();
  });
});
