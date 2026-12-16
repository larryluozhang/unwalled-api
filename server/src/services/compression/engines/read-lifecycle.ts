import { z } from 'zod';
import { registerEngine } from '../registry.js';
import { textContent, withTextContent } from '../helpers.js';
import { archiveOriginal, ARCHIVE_MAX_CHARS, ARCHIVE_THRESHOLD_CHARS } from '../archive.js';
import type { CompressionEngine, ToolCallOrigin } from '../types.js';

const READ_TOOLS = new Set(['read', 'read_file', 'view', 'cat', 'open_file', 'get_file']);
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'str_replace_editor', 'apply_patch', 'replace']);
const PATH_KEYS = ['path', 'file_path', 'filepath', 'file', 'target'];

function commandPath(command: string): string | null {
  const match = command.match(/(?:^|[;&|]\s*)(?:cat|sed\s+-n\s+\S+|head(?:\s+-\S+)*|tail(?:\s+-\S+)*)\s+["']?([^"'|;&\n]+)["']?/);
  return match?.[1]?.trim() ?? null;
}

function originInfo(origin: ToolCallOrigin): { kind: 'read' | 'write'; path: string } | null {
  const name = origin.name.toLowerCase();
  let args: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(origin.arguments);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
  } catch {
    // Shell tools often carry a plain command string.
  }
  const explicitPath = PATH_KEYS.map(key => args[key]).find(value => typeof value === 'string') as string | undefined;
  const command = typeof args.command === 'string' ? args.command : origin.arguments;
  const path = explicitPath ?? commandPath(command);
  if (!path) return null;
  if (READ_TOOLS.has(name) || /\b(?:cat|sed|head|tail)\b/.test(command)) return { kind: 'read', path };
  if (WRITE_TOOLS.has(name)) return { kind: 'write', path };
  return null;
}

const readLifecycleEngine: CompressionEngine = {
  id: 'read-lifecycle',
  priority: 6,
  lossless: false,
  targets: ['tool-results'],
  configSchema: z.object({ enabled: z.boolean() }).passthrough(),
  apply({ messages, context }) {
    const resultIndexes = new Map<string, number>();
    messages.forEach((message, index) => {
      if (message.role === 'tool' && message.tool_call_id) resultIndexes.set(message.tool_call_id, index);
    });
    const events = [...context.toolCallOrigins.values()]
      .map(origin => ({ origin, info: originInfo(origin), resultIndex: resultIndexes.get(origin.id) }))
      .filter((event): event is typeof event & { info: NonNullable<typeof event.info>; resultIndex: number } =>
        event.info != null && event.resultIndex != null)
      .sort((a, b) => a.origin.messageIndex - b.origin.messageIndex);

    const superseded = new Map<number, string>();
    events.forEach((event, index) => {
      if (event.info.kind !== 'read') return;
      const later = events.slice(index + 1).find(candidate => candidate.info.path === event.info.path);
      if (later) superseded.set(event.resultIndex, event.info.path);
    });

    let readsSuperseded = 0;
    const archivedRefs: string[] = [];
    let archivedChars = 0;
    const output = messages.map((message, index) => {
      const path = superseded.get(index);
      const content = textContent(message);
      if (!path || content == null || context.frozenMessageIndexes.has(index)) return message;
      // Live-zone: when liveZoneOnly is on and this message is before the
      // boundary, keep it byte-identical to preserve the cache prefix.
      if (context.liveZoneStartIndex !== undefined && index < context.liveZoneStartIndex) return message;
      readsSuperseded += 1;
      const next = `[read superseded — "${path}" was re-read or modified later]`;
      const removedChars = content.length - next.length;
      if (removedChars >= ARCHIVE_THRESHOLD_CHARS) {
        // Oversized content cannot be archived — keep the original unchanged
        // rather than irreversibly deleting what cannot be recovered.
        if (content.length > ARCHIVE_MAX_CHARS) return message;
        let ref: string | null = null;
        try {
          ref = archiveOriginal(content);
        } catch {
          // Archive failure is fail-safe: keep the original untouched.
          ref = null;
        }
        if (ref) {
          archivedRefs.push(ref);
          archivedChars += content.length;
          return withTextContent(message, `${next}\n[full output archived: ${ref}]\n`);
        }
        // No archive reference produced — fail-safe: keep the original.
        return message;
      }
      return withTextContent(message, next);
    });
    return {
      messages: output,
      details: {
        readsSuperseded,
        ...(archivedRefs.length > 0 ? { archivedRefs, archivedChars } : {}),
      },
    };
  },
};

registerEngine(readLifecycleEngine);
