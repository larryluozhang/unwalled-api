import { z } from 'zod';
import { registerEngine } from '../registry.js';
import { textContent, withTextContent } from '../helpers.js';
import { archiveOriginal, ARCHIVE_MAX_CHARS, ARCHIVE_THRESHOLD_CHARS } from '../archive.js';
import { extractProtectedValues, scanProtectedSpans } from '../preservation.js';
import type { CompressionEngine, ToolCallOrigin } from '../types.js';

const READ_TOOLS = new Set(['read', 'read_file', 'view', 'cat', 'open_file', 'get_file']);
const WRITE_TOOLS = new Set(['write', 'write_file', 'edit', 'str_replace_editor', 'apply_patch', 'replace']);
const PATH_KEYS = ['path', 'file_path', 'filepath', 'file', 'target'];

/** Upper bound on the unique protected facts embedded in a folded placeholder.
 * Content that cannot fit this budget relies on the `ccr:` reference, or the
 * fold is abandoned and the original message kept unchanged. */
const PRESERVE_MAX_LINES = 40;
const PRESERVE_MAX_CHARS = 4000;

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

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

/** Strips common 1-based line-number prefixes (`  12→ `, `12: `, `12> `) and
 * trailing whitespace so that re-reads of the same content with only micro
 * layout differences compare equal. */
const LINE_NUMBER_PREFIX = /^\s*\d+\s*(?:[:>|]|→)\s*/;

function normalizeContent(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.replace(/\s+$/, '').replace(LINE_NUMBER_PREFIX, ''))
    .join('\n');
}

function normalizedEqual(a: string, b: string): boolean {
  return normalizeContent(a) === normalizeContent(b);
}

/** Mirrors fidelity-gate's per-kind survival checks for a single changed
 * message against the whole candidate output. If every folded message passes
 * this, the global gate accepts the engine result, so one hard-to-preserve
 * message cannot poison the rest of the engine's work. */
function foldedMessageSurvives(changedText: string, output: string): boolean {
  const spanValues = unique(
    scanProtectedSpans(changedText)
      .filter(span => !span.kinds.every(kind => kind === 'number' || kind === 'json-key'))
      .map(span => span.text),
  );
  const protectedTokenSurvival = spanValues.length === 0
    ? 1
    : spanValues.filter(value => output.includes(value)).length / spanValues.length;

  const inputNumbers = unique(extractProtectedValues(changedText, 'number'));
  const outputNumbers = new Set(extractProtectedValues(output, 'number'));
  const numericLiteralsPreserved = inputNumbers.every(value => outputNumbers.has(value));

  const inputKeys = unique(
    extractProtectedValues(changedText, 'json-key').map(value => value.replace(/\s*:\s*$/, '')),
  );
  const jsonKeySurvival = inputKeys.length === 0
    ? 1
    : inputKeys.filter(value => output.includes(value)).length / inputKeys.length;

  const diffHunksPreserved = unique(extractProtectedValues(changedText, 'diff-hunk'))
    .every(value => output.includes(value));
  const criticalLinesPreserved = unique([
    ...extractProtectedValues(changedText, 'error'),
    ...extractProtectedValues(changedText, 'constraint'),
  ]).every(value => output.includes(value));

  return protectedTokenSurvival >= 0.95
    && numericLiteralsPreserved
    && jsonKeySurvival >= 0.9
    && diffHunksPreserved
    && criticalLinesPreserved;
}

interface MissingFacts {
  errors: string[];
  constraints: string[];
  diffs: string[];
  keys: string[];
  numbers: string[];
  others: string[];
}

/** Protected values in `changedText` that do not appear in the retained
 * `context` and would therefore be lost by folding unless embedded in the
 * replacement. */
function collectMissingFacts(changedText: string, context: string): MissingFacts {
  const notIn = (value: string) => !context.includes(value);
  // Numbers must survive as standalone literals (the gate's set-based check),
  // so a substring match would wrongly treat `21` as present inside `4321`.
  const contextNumbers = new Set(extractProtectedValues(context, 'number'));
  return {
    errors: unique(extractProtectedValues(changedText, 'error')).filter(notIn),
    constraints: unique(extractProtectedValues(changedText, 'constraint')).filter(notIn),
    diffs: unique(extractProtectedValues(changedText, 'diff-hunk')).filter(notIn),
    keys: unique(extractProtectedValues(changedText, 'json-key').map(v => v.replace(/\s*:\s*$/, ''))).filter(notIn),
    numbers: unique(extractProtectedValues(changedText, 'number'))
      .filter(value => !contextNumbers.has(value)),
    others: unique(
      scanProtectedSpans(changedText)
        .filter(span => span.kinds.some(kind =>
          kind === 'path' || kind === 'inline-code' || kind === 'url'
          || kind === 'stack-trace' || kind === 'key-value' || kind === 'fenced-code'))
        .map(span => span.text),
    ).filter(notIn),
  };
}

function renderFacts(facts: MissingFacts): string[] {
  const lines: string[] = [];
  let budget = PRESERVE_MAX_CHARS;
  let budgetLines = PRESERVE_MAX_LINES;
  const push = (prefix: string, values: string[]) => {
    for (const value of values) {
      const line = `${prefix}${value}`;
      if (line.length > budget || budgetLines <= 0) return;
      lines.push(line);
      budget -= line.length;
      budgetLines -= 1;
    }
  };
  push('error= ', facts.errors);
  push('constraint= ', facts.constraints);
  push('diff= ', facts.diffs);
  push('key= ', facts.keys);
  push('num= ', facts.numbers);
  push('', facts.others);
  return lines;
}

interface Plan {
  type: 'identical' | 'changed';
  path: string;
  targetId?: string;
}

function placeholderFor(path: string, plan: Plan, facts: string[]): string {
  const header = plan.type === 'identical'
    ? `[identical to later read of "${path}" (tool_call_id=${plan.targetId})]`
    : `[read superseded — "${path}" was re-read or modified later (key facts retained)]`;
  if (facts.length === 0) return `${header}\n`;
  return `${header}\n${facts.join('\n')}\n`;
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

    // Frozen / pre-live-zone messages stay byte-identical.
    const blocked = new Set<number>();
    messages.forEach((message, index) => {
      if (context.frozenMessageIndexes.has(index)) blocked.add(index);
      if (context.liveZoneStartIndex !== undefined && index < context.liveZoneStartIndex) blocked.add(index);
    });

    const resultText = (index: number): string | null => textContent(messages[index]);

    // Last event per path: when the final same-path action is a retained read,
    // an earlier identical read can collapse to a pointer that references it.
    const lastEventForPath = new Map<string, { kind: 'read' | 'write'; resultIndex: number; toolCallId: string }>();
    for (const event of events) {
      lastEventForPath.set(event.info.path, {
        kind: event.info.kind,
        resultIndex: event.resultIndex,
        toolCallId: event.origin.id,
      });
    }

    const superseded = new Map<number, string>();
    events.forEach((event, index) => {
      if (event.info.kind !== 'read') return;
      const later = events.slice(index + 1).find(candidate => candidate.info.path === event.info.path);
      if (later) superseded.set(event.resultIndex, event.info.path);
    });

    const plan = new Map<number, Plan>();
    for (const [index, path] of superseded) {
      if (blocked.has(index)) continue;
      const content = resultText(index);
      if (content == null) continue;
      const last = lastEventForPath.get(path);
      const targetContent = last ? resultText(last.resultIndex) : null;
      const identical = last != null
        && last.kind === 'read'
        && last.resultIndex !== index
        && targetContent != null
        && (content === targetContent || normalizedEqual(content, targetContent));
      if (identical) {
        plan.set(index, { type: 'identical', path, targetId: last.toolCallId });
      } else if (content.length <= ARCHIVE_MAX_CHARS) {
        plan.set(index, { type: 'changed', path });
      }
      // Oversized changed content that cannot be archived stays unchanged.
    }

    const outputText = (excludeIndex?: number): string =>
      working
        .filter((_, index) => index !== excludeIndex)
        .map(message => textContent(message) ?? '')
        .join('\n');

    // Start from the unchanged conversation and fold one message at a time,
    // computing each placeholder's unique facts against the other retained
    // messages (so the message's own original text is never counted as "kept").
    const working = messages.slice();
    for (const [index, p] of [...plan.entries()].sort((a, b) => a[0] - b[0])) {
      const orig = resultText(index);
      if (orig == null) continue;
      const facts = renderFacts(collectMissingFacts(orig, outputText(index)));


      working[index] = withTextContent(messages[index], placeholderFor(p.path, p, facts));
    }

    // Stabilize: drop any fold that cannot satisfy the fidelity gate against the
    // final output (budget exhausted, oversized, or not shrinking) by restoring
    // the original message. Un-folding only re-adds content, so it converges.
    let guard = 0;
    while (guard < 20) {
      guard += 1;
      const out = outputText();
      let dropped = false;
      for (const [index] of [...plan.entries()]) {
        const orig = resultText(index);
        const replaced = textContent(working[index]);
        if (orig == null || replaced == null) continue;
        if (replaced.length >= orig.length || !foldedMessageSurvives(orig, out)) {
          working[index] = messages[index];
          plan.delete(index);
          dropped = true;
          break;
        }
      }
      if (!dropped) break;
    }

    let readsSuperseded = 0;
    const archivedRefs: string[] = [];
    let archivedChars = 0;
    for (const [index, p] of [...plan.entries()].sort((a, b) => a[0] - b[0])) {
      readsSuperseded += 1;
      if (p.type === 'identical') continue; // full text retained by the later read
      const orig = resultText(index);
      if (orig == null) continue;
      const current = textContent(working[index]);
      if (current == null) continue;
      const removedChars = orig.length - current.length;
      if (removedChars >= ARCHIVE_THRESHOLD_CHARS) {
        let ref: string | null = null;
        try {
          ref = archiveOriginal(orig, context.sessionKey);
        } catch {
          // Archive failure is fail-safe: keep the folded message with its
          // preserved facts (the protected values still survive).
          ref = null;
        }
        if (ref) {
          archivedRefs.push(ref);
          archivedChars += orig.length;
          working[index] = withTextContent(messages[index], `${current}[full output archived: ${ref}]\n`);
        }
      }
    }
    return {
      messages: working,
      details: {
        readsSuperseded,
        ...(archivedRefs.length > 0 ? { archivedRefs, archivedChars } : {}),
      },
    };
  },
};

registerEngine(readLifecycleEngine);
