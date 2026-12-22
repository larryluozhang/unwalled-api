import { z } from 'zod';
import { registerToolSchemaFilter } from '../registry.js';
import { textContent } from '../helpers.js';
import type {
  ChatMessage,
  ChatToolDefinition,
} from '@freellmapi/shared/types.js';
import type { ToolSchemaFilter } from '../types.js';

// ── Tool-schema relevance filtering (P2) ─────────────────────────────────────
//
// Models like Claude Code / Kimi Code ship 50–200 tool definitions on every
// turn. When the definitions dominate the prompt, only the tools plausibly
// relevant to the CURRENT turn are worth paying for. This filter keeps a
// deterministic, relevance-ranked subset and lets the rest fall out — but it is
// strictly fail-open: if the client would still have called a dropped tool, the
// proxy detects the call (pipeline.ts `droppedToolCalled`) and re-sends the full
// tool list on a single retry. See `applyToolSchemaFilter` in this module and
// the surfaces' fail-open recovery in routes/proxy.ts.
//
// Design constraints (from the contract):
//  - PURE local determinism — no external model calls, no network.
//  - fail-open — any throw, any non-shrink, or any tool the client actually
//    called in the current turn is kept. The caller forwards the original list
//    when the filter declines.
//  - never hard-code personal gateway hosts or model aliases.

/** Below this many tools the filter is a no-op — a small list is already cheap
 * and dropping from it only risks a needless recovery round-trip. */
export const TOOL_SCHEMA_MIN_TOOLS = 12;
/** Below this serialized size (chars) the filter is a no-op. Mirrors the spirit
 * of the autoTriggerEstTokens gate: don't touch a prompt that is already small. */
export const TOOL_SCHEMA_MIN_CHARS = 24_000;
/** Tools the client invoked earlier in the conversation are always kept, so the
 * model can continue a multi-step tool chain without a recovery round-trip. */
export const TOOL_SCHEMA_RECENT_TURNS = 6;

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'else', 'of', 'to', 'in',
  'on', 'at', 'by', 'for', 'with', 'from', 'as', 'is', 'are', 'was', 'were',
  'be', 'been', 'being', 'this', 'that', 'these', 'those', 'it', 'its', 'you',
  'your', 'we', 'our', 'they', 'them', 'their', 'i', 'me', 'my', 'he', 'she',
  'his', 'her', 'do', 'does', 'did', 'can', 'could', 'should', 'would', 'will',
  'shall', 'may', 'might', 'must', 'have', 'has', 'had', 'not', 'no', 'so',
  'please', 'let', 'lets', 'want', 'need', 'use', 'using', 'make', 'made',
  'get', 'got', 'into', 'out', 'up', 'down', 'over', 'under', 'again', 'also',
  'just', 'now', 'here', 'there', 'what', 'which', 'who', 'how', 'why', 'when',
  'where', 'all', 'any', 'some', 'more', 'most', 'much', 'many', 'very', 'too',
]);

const WORD_RE = /[\p{L}\p{N}_]{2,}/gu;

function tokenize(text: string): string[] {
  const raw = text.toLowerCase().match(WORD_RE) ?? [];
  return raw.filter(token => token.length >= 2 && !STOPWORDS.has(token));
}

function toolName(tool: ChatToolDefinition): string {
  return tool.function?.name ?? '';
}

/** The full text a tool contributes to relevance scoring: its name, split on
 * camelCase / snake_case / kebab-case boundaries, plus its description and
 * parameter names. */
function toolKeywords(tool: ChatToolDefinition): Set<string> {
  const out = new Set<string>();
  const name = toolName(tool);
  // Split identifiers: run_command → run, command; readFile → read, file.
  for (const part of name.split(/[_\-\s]+/).flatMap(seg => seg.split(/(?=[A-Z])/))) {
    const token = part.toLowerCase();
    if (token.length >= 2 && !STOPWORDS.has(token)) out.add(token);
  }
  const desc = tool.function?.description ?? '';
  for (const token of tokenize(desc)) out.add(token);
  const params = tool.function?.parameters as Record<string, unknown> | undefined;
  if (params && typeof params === 'object') {
    const props = (params as { properties?: Record<string, unknown> }).properties;
    if (props && typeof props === 'object') {
      for (const key of Object.keys(props)) {
        for (const token of tokenize(key)) out.add(token);
      }
    }
  }
  return out;
}

/** Build the relevance query from the trailing turns of the conversation:
 * the last user message plus any assistant tool-call intent. Bounded so a huge
 * history does not drown the current-turn signal. */
function queryKeywords(messages: ChatMessage[], recentTurns: number = TOOL_SCHEMA_RECENT_TURNS): Set<string> {
  const out = new Set<string>();
  const start = Math.max(0, messages.length - recentTurns);
  for (let index = messages.length - 1; index >= start; index -= 1) {
    const message = messages[index];
    const content = textContent(message);
    if (content) for (const token of tokenize(content)) out.add(token);
    for (const call of message.tool_calls ?? []) {
      for (const token of tokenize(call.function.name)) out.add(token);
    }
  }
  return out;
}

/** Tool names the client already invoked in the retained window — always kept
 * so an in-progress multi-step tool chain is never interrupted. */
function recentlyCalledTools(messages: ChatMessage[], recentTurns: number = TOOL_SCHEMA_RECENT_TURNS): Set<string> {
  const out = new Set<string>();
  const start = Math.max(0, messages.length - recentTurns);
  for (let index = start; index < messages.length; index += 1) {
    for (const call of messages[index].tool_calls ?? []) {
      if (call.function?.name) out.add(call.function.name);
    }
  }
  return out;
}

function serializedChars(tools: ChatToolDefinition[]): number {
  return JSON.stringify(tools).length;
}

interface ScoredTool {
  tool: ChatToolDefinition;
  index: number;
  score: number;
}

/**
 * Rank tools by relevance to the current turn. Deterministic: ties break on
 * the tool's original position so the same request always yields the same
 * subset (important — the forwarded tools array feeds the provider cache
 * prefix, so non-determinism would invalidate it every turn).
 */
function rankTools(
  tools: ChatToolDefinition[],
  query: Set<string>,
  pinned: Set<string>,
): ScoredTool[] {
  return tools
    .map((tool, index) => {
      const name = toolName(tool);
      let score = 0;
      if (pinned.has(name)) score += 1000; // already called this turn
      if (query.has(name.toLowerCase())) score += 500; // exact name match
      const keywords = toolKeywords(tool);
      let overlap = 0;
      for (const keyword of keywords) if (query.has(keyword)) overlap += 1;
      score += overlap;
      return { tool, index, score };
    })
    .sort((a, b) => b.score - a.score || a.index - b.index);
}

export interface ToolSchemaFilterOutcome {
  tools: ChatToolDefinition[];
  dropped: string[];
  originalCount: number;
  keptCount: number;
  originalChars: number;
  keptChars: number;
}

/**
 * The deterministic core. Given the full tools list and the conversation,
 * return the subset worth forwarding. Pure — no side effects. The pipeline
 * decides whether to accept the result (threshold / fail-open gates live there
 * and in the caller).
 */
export function applyToolSchemaFilter(
  tools: ChatToolDefinition[],
  messages: ChatMessage[],
  opts: { maxTools: number; keepRecent?: number },
): ToolSchemaFilterOutcome {
  const originalChars = serializedChars(tools);
  if (tools.length === 0) {
    return { tools, dropped: [], originalCount: 0, keptCount: 0, originalChars, keptChars: originalChars };
  }
  const maxTools = Math.max(1, Math.min(tools.length, Math.floor(opts.maxTools)));
  if (maxTools >= tools.length) {
    return { tools, dropped: [], originalCount: tools.length, keptCount: tools.length, originalChars, keptChars: originalChars };
  }
  const recentTurns = typeof opts.keepRecent === 'number' && opts.keepRecent >= 0
    ? opts.keepRecent
    : TOOL_SCHEMA_RECENT_TURNS;
  const query = queryKeywords(messages, recentTurns);
  const pinned = recentlyCalledTools(messages, recentTurns);
  const ranked = rankTools(tools, query, pinned);
  // Always keep the top `maxTools` by score. Pinned tools (score >= 1000) are
  // guaranteed to be inside the top block because their score dominates.
  const keptSet = new Set<ChatToolDefinition>();
  for (let i = 0; i < maxTools; i += 1) keptSet.add(ranked[i].tool);
  // Preserve the client's original ordering for the forwarded array — providers
  // and cache-affinity hashing both assume a stable order.
  const kept = tools.filter(tool => keptSet.has(tool));
  const dropped = tools.filter(tool => !keptSet.has(tool)).map(toolName).filter(Boolean);
  return {
    tools: kept,
    dropped,
    originalCount: tools.length,
    keptCount: kept.length,
    originalChars,
    keptChars: serializedChars(kept),
  };
}

/** A dropped tool name that the client nevertheless invoked (e.g. the model
 * recovered the name from context, or the client re-ran a stale plan). The
 * pipeline uses this to trigger a single full-tools retry — fail-open. */
export function isDroppedToolCall(calledNames: Iterable<string>, dropped: Iterable<string>): boolean {
  const droppedSet = new Set(dropped);
  for (const name of calledNames) if (droppedSet.has(name)) return true;
  return false;
}

const toolSchemaFilter: ToolSchemaFilter = {
  id: 'toolschema',
  priority: 20,
  configSchema: z.object({
    enabled: z.boolean(),
    minTools: z.number().int().positive().default(TOOL_SCHEMA_MIN_TOOLS),
    minChars: z.number().int().positive().default(TOOL_SCHEMA_MIN_CHARS),
    maxTools: z.number().int().positive().default(24),
    keepRecentTurns: z.number().int().nonnegative().default(TOOL_SCHEMA_RECENT_TURNS),
  }).passthrough(),
  apply({ messages, tools, config }) {
    const minTools = typeof config.minTools === 'number' ? config.minTools : TOOL_SCHEMA_MIN_TOOLS;
    const minChars = typeof config.minChars === 'number' ? config.minChars : TOOL_SCHEMA_MIN_CHARS;
    const maxTools = typeof config.maxTools === 'number' ? config.maxTools : 24;
    const keepRecentTurns = typeof config.keepRecentTurns === 'number' ? config.keepRecentTurns : TOOL_SCHEMA_RECENT_TURNS;
    if (tools.length < minTools) {
      return { tools, details: { discarded: 'under-threshold', reason: 'minTools' } };
    }
    if (serializedChars(tools) < minChars) {
      return { tools, details: { discarded: 'under-threshold', reason: 'minChars' } };
    }
    const outcome = applyToolSchemaFilter(tools, messages, { maxTools, keepRecent: keepRecentTurns });
    if (outcome.keptChars >= outcome.originalChars) {
      // Nothing to gain — decline so the pipeline forwards the original list.
      return { tools, details: { discarded: 'inflation', ...outcome } };
    }
    return { tools: outcome.tools, details: { ...outcome } };
  },
};

registerToolSchemaFilter(toolSchemaFilter);
