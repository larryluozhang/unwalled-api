import type { Request } from 'express';

function firstNonEmptyHeader(req: Request, names: string[]): string | undefined {
  for (const name of names) {
    const raw = req.headers[name.toLowerCase()];
    const value = Array.isArray(raw) ? raw[0] : raw;
    if (typeof value === 'string') {
      const trimmed = value.trim();
      if (trimmed) return trimmed;
    }
  }
  return undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Session identifier stamped inside Anthropic `metadata.user_id`. Clients such
 * as Claude Code encode a JSON blob (or `session_...` suffix) in user_id; only a
 * genuine per-session field is extracted — a bare user/account id must never be
 * reused as a session key or unrelated conversations would share a ledger.
 */
export function sessionIdFromMetadata(metadata: unknown): string | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const userId = (metadata as { user_id?: unknown }).user_id;
  if (typeof userId !== 'string' || !userId) return undefined;
  try {
    const parsed = JSON.parse(userId) as { session_id?: unknown };
    if (parsed && typeof parsed === 'object') {
      return nonEmptyString(parsed.session_id);
    }
  } catch {
    // Not JSON — fall through to a `session_id=` query segment if present.
  }
  const match = /(?:^|[?&\s])session_id=([A-Za-z0-9_-]{8,128})/.exec(userId);
  return match ? match[1] : undefined;
}

/**
 * Resolve the conversation key used to tag compression_archive and
 * compression_message_ledger rows. Clients disagree on where the conversation
 * id lives: Kimi Code sends body.prompt_cache_key, Claude Code sends
 * x-claude-code-session-id, Codex sends x-codex-session-id / session-id, and
 * generic OpenAI clients send x-session-id. Header names take precedence, then
 * body fields, so an explicit session header always wins.
 */
export function resolveCompressionSessionKey(
  req: Request,
  body?: Record<string, unknown> | null,
): string | undefined {
  const headerKey = firstNonEmptyHeader(req, [
    'x-session-id',
    'x-claude-code-session-id',
    'x-codex-session-id',
    'session-id',
    'x-ollama-session-id',
  ]);
  if (headerKey) return headerKey;

  if (!body || typeof body !== 'object') return undefined;
  const promptCacheKey = nonEmptyString(body.prompt_cache_key);
  if (promptCacheKey) return promptCacheKey;

  return sessionIdFromMetadata(body.metadata);
}
