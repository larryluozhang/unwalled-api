import crypto from 'node:crypto';
import { getDb } from '../../db/index.js';
import type { ChatMessage } from '@freellmapi/shared/types.js';

export const LEDGER_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const LEDGER_MAX_ROWS = 5_000;
export const LEDGER_MAX_SOURCE_MESSAGES = 2_000;
export const LEDGER_PRUNE_INTERVAL_MS = 60 * 60 * 1000;

const DEFAULT_MODEL = 'default';
const MAX_LOOKUP_ROWS = 5;

let lastPrunedAtMs = 0;

interface LedgerSlot {
  sourceHash: string;
  compressed: ChatMessage;
}

interface LedgerRow {
  slots_json: string;
  expires_at_ms: number;
}

export function messageHash(message: ChatMessage): string {
  return crypto.createHash('sha256').update(JSON.stringify(message)).digest('hex');
}

export interface FrozenLedgerPrefix {
  frozenIndexes: Set<number>;
  seeded: Map<number, ChatMessage>;
}

/**
 * Match incoming (uncompressed) messages against previously recorded
 * compression results by content hash, returning the longest contiguous
 * matching prefix. Because alignment is keyed by content hash rather than
 * array position, a compacted message never shifts another slot's result onto
 * an unrelated original message.
 */
export function findFrozenLedgerPrefix(
  messages: ChatMessage[],
  sessionKey: string | undefined,
  scope: string,
): FrozenLedgerPrefix {
  const result: FrozenLedgerPrefix = { frozenIndexes: new Set(), seeded: new Map() };
  if (!sessionKey || messages.length === 0) return result;

  try {
    pruneLedger();
    const rows = getDb().prepare(`
      SELECT slots_json, expires_at_ms
        FROM compression_message_ledger
       WHERE session_key = ? AND model = ?
       ORDER BY updated_at_ms DESC
       LIMIT ?
    `).all(sessionKey, scope || DEFAULT_MODEL, MAX_LOOKUP_ROWS) as LedgerRow[];

    const now = Date.now();
    for (const row of rows) {
      if (row.expires_at_ms <= now) continue;
      const parsed = JSON.parse(row.slots_json) as LedgerSlot[];
      if (!Array.isArray(parsed) || parsed.length === 0) continue;

      const queues = new Map<string, ChatMessage[]>();
      for (const slot of parsed) {
        if (!slot || typeof slot.sourceHash !== 'string' || !slot.compressed) continue;
        const queue = queues.get(slot.sourceHash);
        if (queue) queue.push(slot.compressed);
        else queues.set(slot.sourceHash, [slot.compressed]);
      }

      const candidate: FrozenLedgerPrefix = { frozenIndexes: new Set(), seeded: new Map() };
      for (let index = 0; index < messages.length; index += 1) {
        const queue = queues.get(messageHash(messages[index]));
        if (!queue || queue.length === 0) break;
        candidate.seeded.set(index, queue.shift()!);
        candidate.frozenIndexes.add(index);
      }

      if (candidate.frozenIndexes.size > result.frozenIndexes.size) {
        return candidate;
      }
    }
  } catch {
    // Ledger lookup must never break compression or the request path.
  }
  return result;
}

/**
 * Record aligned (original -> compressed) pairs for the next turn. Only writes
 * when the pipeline preserved array cardinality, so `source[i]` genuinely maps
 * to `compressed[i]`; otherwise the previous ledger row is left intact.
 */
export function recordMessageLedger(
  source: ChatMessage[],
  compressed: ChatMessage[],
  sessionKey: string | undefined,
  scope: string,
): void {
  if (!sessionKey || source.length === 0 || source.length !== compressed.length) return;
  try {
    pruneLedger();
    const db = getDb();
    const now = Date.now();
    const expiresAtMs = now + LEDGER_TTL_MS;
    const modelKey = scope || DEFAULT_MODEL;

    const boundedSource = source.slice(0, LEDGER_MAX_SOURCE_MESSAGES);
    const boundedCompressed = compressed.slice(0, LEDGER_MAX_SOURCE_MESSAGES);
    const slots: LedgerSlot[] = boundedSource.map((msg, i) => ({
      sourceHash: messageHash(msg),
      compressed: boundedCompressed[i],
    }));

    const previous = db.prepare(`
      SELECT id, slots_json, source_count
        FROM compression_message_ledger
       WHERE session_key = ? AND model = ? AND expires_at_ms > ?
       ORDER BY updated_at_ms DESC
       LIMIT 1
    `).get(sessionKey, modelKey, now) as {
      id: string;
      slots_json: string;
      source_count: number;
    } | undefined;

    // Keep an older, longer ledger when this turn is just a truncated view of it
    // (e.g. a client branch); otherwise replace so a rewrite is never stale.
    if (previous && previous.source_count > slots.length && storedPrefixMatches(previous.slots_json, slots)) {
      db.prepare(`
        UPDATE compression_message_ledger
           SET updated_at_ms = ?, expires_at_ms = ?
         WHERE id = ?
      `).run(now, expiresAtMs, previous.id);
      return;
    }

    const contentHash = crypto.createHash('sha256').update(JSON.stringify(slots)).digest('hex');
    db.prepare('DELETE FROM compression_message_ledger WHERE session_key = ? AND model = ?')
      .run(sessionKey, modelKey);
    db.prepare(`
      INSERT INTO compression_message_ledger
        (id, session_key, model, source_count, slots_json, content_hash, created_at_ms, updated_at_ms, expires_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      crypto.randomUUID(),
      sessionKey,
      modelKey,
      slots.length,
      JSON.stringify(slots),
      contentHash,
      now,
      now,
      expiresAtMs,
    );
  } catch {
    // Ledger persistence must never break compression or the request path.
  }
}

function storedPrefixMatches(slotsJson: string, prefixSlots: LedgerSlot[]): boolean {
  const stored = JSON.parse(slotsJson) as LedgerSlot[];
  if (!Array.isArray(stored) || stored.length < prefixSlots.length) return false;
  for (let index = 0; index < prefixSlots.length; index += 1) {
    if (stored[index].sourceHash !== prefixSlots[index].sourceHash) return false;
    if (JSON.stringify(stored[index].compressed) !== JSON.stringify(prefixSlots[index].compressed)) {
      return false;
    }
  }
  return true;
}

export function _clearMessageLedgerForTesting(): void {
  getDb().prepare('DELETE FROM compression_message_ledger').run();
  lastPrunedAtMs = 0;
}

function pruneLedger(): void {
  const now = Date.now();
  if (now - lastPrunedAtMs < LEDGER_PRUNE_INTERVAL_MS) return;
  const db = getDb();
  db.prepare('DELETE FROM compression_message_ledger WHERE expires_at_ms <= ?').run(now);
  db.prepare(`
    DELETE FROM compression_message_ledger
     WHERE id NOT IN (
       SELECT id FROM compression_message_ledger
        ORDER BY updated_at_ms DESC
        LIMIT ?
     )
  `).run(LEDGER_MAX_ROWS);
  lastPrunedAtMs = now;
}
