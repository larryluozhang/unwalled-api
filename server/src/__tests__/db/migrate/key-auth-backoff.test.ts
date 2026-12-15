import Database from 'better-sqlite3';
import { afterEach, describe, expect, it } from 'vitest';
import { up, down } from '../../../db/migrations/20261215_000001_key_auth_backoff.js';

function makeDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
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
  db.prepare("INSERT INTO api_keys (platform, label, encrypted_key, iv, auth_tag) VALUES ('radeon', 'r', 'k1', 'i', 't')").run();
  return db;
}

const dbs: Database.Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
});

function columnNames(db: Database.Database): string[] {
  return (db.prepare('PRAGMA table_info(api_keys)').all() as { name: string }[]).map(c => c.name);
}

describe('20261215_000001_key_auth_backoff migration', () => {
  it('adds the persisted auth-backoff columns with the expected defaults', () => {
    const db = makeDb();
    dbs.push(db);

    up(db);

    const cols = columnNames(db);
    expect(cols).toContain('auth_failure_count');
    expect(cols).toContain('auth_backoff_until_ms');

    const info = (db.prepare('PRAGMA table_info(api_keys)').all() as { name: string; notnull: number; dflt_value: unknown }[])
      .filter(c => c.name === 'auth_failure_count' || c.name === 'auth_backoff_until_ms');
    const count = info.find(c => c.name === 'auth_failure_count')!;
    const until = info.find(c => c.name === 'auth_backoff_until_ms')!;
    expect(count.notnull).toBe(1);
    // PRAGMA reports dflt_value as a string; the effective default is 0.
    expect(Number(count.dflt_value)).toBe(0);
    // The nullable window column defaults to NULL (no backoff).
    expect(until.notnull).toBe(0);
    expect(until.dflt_value).toBeNull();

    const row = db.prepare('SELECT auth_failure_count, auth_backoff_until_ms FROM api_keys').get() as
      | { auth_failure_count: number; auth_backoff_until_ms: number | null }
      | undefined;
    expect(row).toEqual({ auth_failure_count: 0, auth_backoff_until_ms: null });
  });

  it('is idempotent when run twice', () => {
    const db = makeDb();
    dbs.push(db);

    up(db);
    up(db);

    const cols = columnNames(db);
    expect(cols.filter(c => c === 'auth_failure_count')).toHaveLength(1);
    expect(cols.filter(c => c === 'auth_backoff_until_ms')).toHaveLength(1);
  });

  it('down drops the columns and preserves rows', () => {
    const db = makeDb();
    dbs.push(db);
    up(db);
    db.prepare("UPDATE api_keys SET auth_failure_count = 3, auth_backoff_until_ms = 999999").run();

    down(db);

    const cols = columnNames(db);
    expect(cols).not.toContain('auth_failure_count');
    expect(cols).not.toContain('auth_backoff_until_ms');
    const n = db.prepare('SELECT COUNT(*) AS n FROM api_keys').get() as { n: number };
    expect(n.n).toBe(1);
  });
});
