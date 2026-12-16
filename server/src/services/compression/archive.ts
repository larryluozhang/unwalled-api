import crypto from 'node:crypto';
import { getDb } from '../../db/index.js';

export const ARCHIVE_TTL_MS = 24 * 60 * 60 * 1000; // 24h
export const ARCHIVE_MAX_CHARS = 256 * 1024; // 256 KB

/** A lossy engine only archives the original when it removes at least this
 * many chars, so small rewrites don't bloat the archive table. */
export const ARCHIVE_THRESHOLD_CHARS = 500;

export interface ArchiveEntry {
  id: string;
  content_hash: string;
  session_key: string | null;
  original_chars: number;
  original_text: string;
  created_at_ms: number;
  expires_at_ms: number;
}

/**
 * Persist the original content of a tool result before a lossy engine removes
 * it. The caller supplies the content and (optionally) a session key; the
 * service computes a content hash, truncates oversized content to keep the
 * table bounded, prunes expired rows, and stores the entry.
 *
 * Returns the `ccr:<hash>` reference id to embed in the compressed output, or
 * null when the content is empty / too large to be worth archiving.
 */
export function archiveOriginal(
  content: string,
  sessionKey?: string,
  opts: { ttlMs?: number; maxChars?: number } = {},
): string | null {
  if (!content) return null;
  const ttlMs = opts.ttlMs ?? ARCHIVE_TTL_MS;
  const maxChars = opts.maxChars ?? ARCHIVE_MAX_CHARS;
  if (content.length > maxChars) return null; // too large — do not archive

  const db = getDb();
  const now = Date.now();

  // Prune expired rows on write so the table stays bounded.
  db.prepare('DELETE FROM compression_archive WHERE expires_at_ms <= ?').run(now);

  const hash = crypto.createHash('sha256').update(content).digest('hex');
  const id = `ccr:${hash.slice(0, 16)}`;
  const existing = db.prepare(
    'SELECT original_text FROM compression_archive WHERE content_hash = ?',
  ).get(hash) as { original_text: string } | undefined;

  if (existing) {
    // Already archived — refresh the session key and TTL.
    db.prepare(`
      UPDATE compression_archive
         SET session_key = COALESCE(?, session_key),
             expires_at_ms = ?
       WHERE content_hash = ?
    `).run(sessionKey ?? null, now + ttlMs, hash);
    return id;
  }

  db.prepare(`
    INSERT INTO compression_archive
      (id, content_hash, session_key, original_chars, original_text, created_at_ms, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(id, hash, sessionKey ?? null, content.length, content, now, now + ttlMs);
  return id;
}

/**
 * Retrieve the archived original for a `ccr:<hash>` reference. Returns the
 * stored text, or throws a descriptive error when the row is missing or
 * expired.
 */
export function retrieveArchived(referenceId: string): string {
  const db = getDb();
  const now = Date.now();
  const hash = referenceId.replace(/^ccr:/, '');
  const row = db.prepare(`
    SELECT original_text, expires_at_ms
      FROM compression_archive
     WHERE content_hash = ?
        OR id = ?
  `).get(hash, referenceId) as { original_text: string; expires_at_ms: number } | undefined;

  if (!row) {
    throw new Error(`Archived content not found: ${referenceId}`);
  }
  if (row.expires_at_ms <= now) {
    throw new Error(`Archived content expired: ${referenceId}`);
  }
  return row.original_text;
}
