import type { ChatMessage } from '@freellmapi/shared/types.js';

/**
 * Compute the first message index that lossy engines may rewrite when
 * liveZoneOnly is enabled.
 *
 * The boundary is:
 *   1. The index of the last message whose role is 'user' — the most recent
 *      human turn. If no user message exists, fall back to the last message.
 *   2. Because tool results come after the last user message (as the assistant
 *      turn that answers it), they fall at or after the boundary and therefore
 *      belong to the live zone automatically.
 *
 * Messages before the boundary are the stable multi-turn prefix. Rewriting
 * them (toolfilter collapsing an old command's output, read-lifecycle
 * superseding a stale read) would change the bytes sent upstream on every
 * request and invalidate the upstream provider's prompt-cache prefix.
 */
export function computeLiveZoneStartIndex(messages: ChatMessage[]): number {
  if (messages.length === 0) return 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'user') return index;
  }
  return messages.length - 1;
}
