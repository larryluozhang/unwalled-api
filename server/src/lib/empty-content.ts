// Empty-content normalization for outbound chat messages (#200/che.42/che.43).
//
// Strict relays reject an empty message content in different spellings:
//   qnaigc        '' → 'text content is empty', [] → 'Field required',
//                 null → 'message content is required'
//   radeon        any empty content → 'messages: Validation error: message
//                 content cannot be empty' (observed live 2026-12-04/05,
//                 Kimi Code CLI turns, 24 hits on keys 3/49)
// The route-level message build already fixes the shapes it sees, but later
// outbound steps (compression, context handoff, reasoning restore, GitHub
// trim) can run AFTER it and leave an empty turn behind. This pass runs on the
// final outbound copy, right before the provider call.

import type { ChatMessage } from '@freellmapi/shared/types.js';

/** Placeholder for a tool result that returned nothing. A neutral note reads
 * better to the model than '' and is accepted by every relay seen so far. */
export const EMPTY_TOOL_RESULT = '(no output)';

/** True when a message content carries no text and no non-text part. */
export function isEmptyMessageContent(content: unknown): boolean {
  if (content == null) return true;
  if (typeof content === 'string') return content.length === 0;
  if (!Array.isArray(content)) return false;
  for (const part of content) {
    if (part == null || typeof part !== 'object') continue;
    const p = part as Record<string, unknown>;
    // Any non-text part (image_url, file, audio…) is real content.
    if (p.type !== 'text') return false;
    const text = p.text;
    if (typeof text === 'string' && text.length > 0) return false;
    if (text != null && typeof text !== 'string') return false;
  }
  return true;
}

/**
 * Drop messages that would be sent with empty content and fill empty tool
 * results. Dropped turns carry no information, so removal is lossless:
 *   - system/user with empty content → dropped
 *   - assistant with empty content and no tool_calls → dropped
 *   - tool with empty content → '(no output)'
 * Returns the SAME array when nothing changed (identity keeps hot path
 * allocation-free).
 */
export function dropEmptyOutboundMessages(messages: ChatMessage[]): ChatMessage[] {
  let out: ChatMessage[] | undefined = messages;
  let changed = false;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    const empty = isEmptyMessageContent(m.content);
    if (!empty) continue;
    if (m.role === 'tool') {
      if (!changed) out = messages.slice();
      out[i] = { ...m, content: EMPTY_TOOL_RESULT };
      changed = true;
      continue;
    }
    const hasToolCalls = Array.isArray(m.tool_calls) && m.tool_calls.length > 0;
    // Assistant null alongside tool_calls is the legal OpenAI shape — keep.
    if (m.role === 'assistant' && hasToolCalls) continue;
    if (!changed) out = messages.slice();
    out[i] = null as unknown as ChatMessage;
    changed = true;
  }
  if (!changed) return messages;
  return (out as (ChatMessage | null)[]).filter((x): x is ChatMessage => x !== null);
}

/** One-line shape summary of a messages array, for 400 diagnostics. */
export function describeMessageShapes(messages: ChatMessage[]): string {
  return messages
    .map((m, i) => {
      const c: unknown = m.content;
      let shape: string;
      if (c == null) shape = String(c);
      else if (typeof c === 'string') shape = c.length === 0 ? "''" : `str(${c.length})`;
      else if (Array.isArray(c)) shape = `[${c.map(p => (partText(p) ?? (partText(p) === '' ? '' : '?'))).join(',')}]`;
      else shape = typeof c;
      return `${i}:${m.role}:${shape}${m.tool_calls?.length ? `+tc${m.tool_calls.length}` : ''}`;
    })
    .join(' ');
}

function partText(p: unknown): string | null {
  if (p == null || typeof p !== 'object') return null;
  const o = p as Record<string, unknown>;
  if (o.type !== 'text') return String(o.type ?? '?');
  const t = o.text;
  return typeof t === 'string' ? (t.length === 0 ? '""' : `t(${t.length})`) : String(t);
}
