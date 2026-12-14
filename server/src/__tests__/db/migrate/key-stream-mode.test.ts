import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, beforeAll } from 'vitest';
import { up, down } from '../../../db/migrations/20261214_000001_key_stream_mode.js';
import { initDb, getDb } from '../../../db/index.js';
import { resolveStreamMode } from '../../../lib/upstream-stream-mode.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE api_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      platform TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      encrypted_key TEXT NOT NULL,
      iv TEXT NOT NULL,
      auth_tag TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'unknown',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      last_checked_at TEXT
    );
  `);
  db.prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag) VALUES ('agentrouter', 'a', 'k1', 'i', 't')").run();
  db.prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag) VALUES ('groq', 'g', 'k2', 'i', 't')").run();
  return db;
}

const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

describe('20261214_000001_key_stream_mode migration (che.49)', () => {
  it('folds a whole setting into agentrouter key rows and deletes the setting', () => {
    const db = makeDb();
    dbs.push(db);
    db.prepare("INSERT INTO settings (key, value) VALUES ('agentrouter_stream_mode', 'whole')").run();

    up(db);

    const cols = (db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[])
      .map(c => c.name);
    expect(cols).toContain('stream_mode');
    const agent = db.prepare("SELECT stream_mode FROM api_keys WHERE platform = 'agentrouter'").get() as
      | { stream_mode: string }
      | undefined;
    expect(agent?.stream_mode).toBe('whole');
    const groq = db.prepare("SELECT stream_mode FROM api_keys WHERE platform = 'groq'").get() as
      | { stream_mode: string }
      | undefined;
    expect(groq?.stream_mode).toBe('');
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'agentrouter_stream_mode'").get()).toBeUndefined();
  });

  it('keeps key rows empty when the setting is ask or absent', () => {
    const db = makeDb();
    dbs.push(db);
    db.prepare("INSERT INTO settings (key, value) VALUES ('agentrouter_stream_mode', 'ask')").run();

    up(db);

    const agent = db.prepare("SELECT stream_mode FROM api_keys WHERE platform = 'agentrouter'").get() as
      | { stream_mode: string }
      | undefined;
    expect(agent?.stream_mode).toBe('');
    expect(db.prepare("SELECT 1 FROM settings WHERE key = 'agentrouter_stream_mode'").get()).toBeUndefined();

    const db2 = makeDb();
    dbs.push(db2);
    up(db2);
    const agent2 = db2.prepare("SELECT stream_mode FROM api_keys WHERE platform = 'agentrouter'").get() as
      | { stream_mode: string }
      | undefined;
    expect(agent2?.stream_mode).toBe('');
  });

  it('down writes back the setting and drops the column', () => {
    const db = makeDb();
    dbs.push(db);
    up(db);
    db.prepare("UPDATE api_keys SET stream_mode = 'whole' WHERE platform = 'agentrouter'").run();

    down(db);

    const setting = db.prepare("SELECT value FROM settings WHERE key = 'agentrouter_stream_mode'").get() as
      | { value: string }
      | undefined;
    expect(setting?.value).toBe('whole');
    const cols = (db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[])
      .map(c => c.name);
    expect(cols).not.toContain('stream_mode');
    const keys = db.prepare('SELECT COUNT(*) AS n FROM api_keys').get() as { n: number };
    expect(keys.n).toBe(2);
  });
});

describe('resolveStreamMode (che.49)', () => {
  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('model pin overrides the key row', () => {
    const db = getDb();
    db.prepare(
      "INSERT INTO models (platform, model_id, display_name, intelligence_rank, speed_rank, size_label, enabled, stream_mode, endpoint_scope) VALUES ('agentrouter', ?, 'M', 1, 1, '', 1, 'ask', '')",
    ).run('gemini-4-neon');
    try {
      expect(resolveStreamMode('agentrouter', 'gemini-4-neon', 'whole')).toBe('ask');
    } finally {
      db.prepare("DELETE FROM models WHERE platform = 'agentrouter' AND model_id = 'gemini-4-neon'").run();
    }
  });

  it('falls back to the key row when there is no pin', () => {
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', 'whole')).toBe('whole');
  });

  it('defaults to ask when both are empty', () => {
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', '')).toBe('ask');
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', null)).toBe('ask');
  });

  it('falls back to ask for an invalid key value', () => {
    expect(resolveStreamMode('agentrouter', 'gemini-4-carbon', 'grpc')).toBe('ask');
  });
});
