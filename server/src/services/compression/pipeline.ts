import crypto from 'node:crypto';
import type { ChatMessage } from '@freellmapi/shared/types.js';
import './engines/index.js';
import {
  compressionConfigFingerprint,
  getCompressionConfig,
  parseCompressionDirective,
  resolveCompressionMode,
} from './config.js';
import { checkFidelity } from './fidelity-gate.js';
import {
  buildToolCallOrigins,
  messageChars,
  messageTokens,
  textContent,
} from './helpers.js';
import { getRegisteredEngines, getRegisteredToolSchemaFilters } from './registry.js';
import { recordCompressionStats } from './stats.js';
import { getDb } from '../../db/index.js';
import { computeLiveZoneStartIndex } from './live-zone.js';
import { findFrozenLedgerPrefix, recordMessageLedger } from './message-ledger.js';
import type {
  CompressRequestOptions,
  CompressionConfig,
  CompressionMode,
  CompressionRequestStats,
  CompressionResult,
  CompressionStageStats,
  ToolCallOrigin,
  ToolSchemaStats,
} from './types.js';
import type { ChatToolDefinition } from '@freellmapi/shared/types.js';

const MODE_ENGINES: Record<CompressionMode, Set<string>> = {
  off: new Set(),
  lossless: new Set(['dedup', 'lite', 'jsoncompact']),
  standard: new Set(['dedup', 'lite', 'read-lifecycle', 'toolfilter', 'jsoncompact']),
  aggressive: new Set([
    'dedup',
    'lite',
    'read-lifecycle',
    'toolfilter',
    'jsoncompact',
    'relevance',
    'aging',
    'hard-budget',
  ]),
};

// Tool-schema filtering is a property of the tools array, not of the message
// mode, but it is still gated by the mode: only standard/aggressive requests
// may shrink the tools list. lossless never touches definitions.
const TOOL_SCHEMA_MODES: Set<CompressionMode> = new Set(['standard', 'aggressive']);

const prefixOccurrences = new Map<string, number>();
const MAX_PREFIXES = 5_000;

function stablePrefixIndexes(messages: ChatMessage[], enabled: boolean): Set<number> {
  const frozen = new Set<number>();
  if (!enabled) return frozen;
  const indexesByHash = new Map<string, number[]>();

  messages.forEach((message, index) => {
    if (message.role !== 'system') return;
    const content = textContent(message);
    if (!content) return;
    const hash = crypto.createHash('sha256').update(content).digest('hex');
    const indexes = indexesByHash.get(hash) ?? [];
    indexes.push(index);
    indexesByHash.set(hash, indexes);
  });

  for (const [hash, indexes] of indexesByHash) {
    const count = (prefixOccurrences.get(hash) ?? 0) + 1;
    prefixOccurrences.delete(hash);
    prefixOccurrences.set(hash, count);
    if (count >= 3) {
      for (const index of indexes) frozen.add(index);
    }
  }

  while (prefixOccurrences.size > MAX_PREFIXES) {
    const oldest = prefixOccurrences.keys().next().value as string | undefined;
    if (!oldest) break;
    prefixOccurrences.delete(oldest);
  }
  return frozen;
}

function emptyStats(chars: number, tokens: number, started: number): CompressionRequestStats {
  return {
    originalChars: chars,
    compressedChars: chars,
    estOriginalTokens: tokens,
    estCompressedTokens: tokens,
    estSavedTokens: 0,
    enginesApplied: [],
    discardedByGate: [],
    durationMs: performance.now() - started,
    stages: [],
    archivedCount: 0,
    archivedChars: 0,
  };
}

function persistRequestStats(
  requestId: string | undefined,
  sessionKey: string | undefined,
  stats: CompressionRequestStats,
  mode: CompressionMode,
): void {
  try {
    const db = getDb();
    const discardReasons = stats.stages
      .filter(stage => stage.discarded && stage.discarded !== 'unchanged' && stage.discarded !== 'disabled')
      .reduce<Record<string, string>>((acc, stage) => {
        acc[stage.engine] = stage.discarded!;
        return acc;
      }, {});
    db.prepare(`
      INSERT INTO compression_request_stats
        (request_id, session_key, mode, original_chars, compressed_chars,
         archived_count, archived_chars, duration_ms, discard_reasons, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      requestId ?? null,
      sessionKey ?? null,
      mode,
      stats.originalChars,
      stats.compressedChars,
      stats.archivedCount ?? 0,
      stats.archivedChars ?? 0,
      Math.round(stats.durationMs),
      JSON.stringify(discardReasons),
      Date.now(),
    );
  } catch {
    // Stats persistence must never break the request path.
  }
}

/**
 * Run the registered tool-schema filters against the request's tools array.
 * Returns the (possibly shrunken) tools list plus stats. Fail-open: any filter
 * exception, or a result that does not shrink, leaves `tools` unchanged. Only
 * runs when the caller supplied tools and at least one filter is enabled.
 *
 * This is intentionally SEPARATE from the message engines: it rewrites
 * options.tools, not messages, and must run even when mode === 'off'? No —
 * like every other engine it is gated by the resolved compression mode. It
 * runs only in standard/aggressive (see TOOL_SCHEMA_MODES), and even then only
 * when the filter's own `enabled` flag is set (default off).
 */
function runToolSchemaFilters(
  tools: ChatToolDefinition[] | undefined,
  messages: ChatMessage[],
  config: CompressionConfig,
  mode: CompressionMode,
  context: {
    frozenMessageIndexes: ReadonlySet<number>;
    toolCallOrigins: ReadonlyMap<string, ToolCallOrigin>;
    liveZoneStartIndex?: number;
    sessionKey?: string;
  },
  targetTokens?: number,
): { tools?: ChatToolDefinition[]; stats?: ToolSchemaStats } {
  if (!tools || tools.length === 0) return {};
  if (!TOOL_SCHEMA_MODES.has(mode)) return {};
  const filters = getRegisteredToolSchemaFilters();
  if (filters.length === 0) return {};
  let currentTools = tools;
  let bestStats: ToolSchemaStats | undefined;
  for (const filter of filters) {
    const engineConfig = config.engines[filter.id] ?? { enabled: false };
    if (!engineConfig.enabled) {
      const originalCount = currentTools.length;
      const originalChars = JSON.stringify(currentTools).length;
      bestStats = {
        originalCount,
        keptCount: originalCount,
        applied: false,
        discarded: 'disabled',
        dropped: [],
        originalChars,
        keptChars: originalChars,
      };
      continue;
    }
    try {
      const validated = filter.configSchema.safeParse({
        ...engineConfig,
        trustProjectFilters: config.trustProjectFilters,
      });
      if (!validated.success) throw new Error(`Invalid ${filter.id} configuration`);
      const result = filter.apply({
        messages,
        tools: currentTools,
        config: validated.data,
        context: {
          mode,
          tools,
          targetTokens,
          frozenMessageIndexes: context.frozenMessageIndexes,
          toolCallOrigins: context.toolCallOrigins,
          ...(context.liveZoneStartIndex !== undefined ? { liveZoneStartIndex: context.liveZoneStartIndex } : {}),
          ...(context.sessionKey ? { sessionKey: context.sessionKey } : {}),
        },
      });
      const details = (result.details ?? {}) as Record<string, unknown>;
      const originalCount = typeof details.originalCount === 'number' ? details.originalCount : currentTools.length;
      const keptCount = typeof details.keptCount === 'number' ? details.keptCount : result.tools.length;
      const originalChars = typeof details.originalChars === 'number' ? details.originalChars : JSON.stringify(currentTools).length;
      const keptChars = typeof details.keptChars === 'number' ? details.keptChars : JSON.stringify(result.tools).length;
      const dropped = Array.isArray(details.dropped) ? details.dropped.map(String) : [];
      const discarded = typeof details.discarded === 'string' ? details.discarded as ToolSchemaStats['discarded'] : undefined;
      if (discarded || keptChars >= originalChars || result.tools.length >= currentTools.length) {
        bestStats = {
          originalCount,
          keptCount: currentTools.length,
          applied: false,
          ...(discarded ? { discarded } : {}),
          dropped: [],
          originalChars,
          keptChars: originalChars,
        };
        continue;
      }
      currentTools = result.tools;
      bestStats = {
        originalCount,
        keptCount,
        applied: true,
        dropped,
        originalChars,
        keptChars,
      };
    } catch {
      const originalCount = currentTools.length;
      const originalChars = JSON.stringify(currentTools).length;
      bestStats = {
        originalCount,
        keptCount: originalCount,
        applied: false,
        discarded: 'exception',
        dropped: [],
        originalChars,
        keptChars: originalChars,
      };
    }
  }
  if (bestStats && bestStats.applied && bestStats.keptChars < bestStats.originalChars) {
    return { tools: currentTools, stats: bestStats };
  }
  return { stats: bestStats };
}

export function compressRequest(
  messages: ChatMessage[],
  options: CompressRequestOptions = {},
): CompressionResult {
  const started = performance.now();
  const config = options.config ?? getCompressionConfig();
  const directive = parseCompressionDirective(options.header);
  const originalChars = messageChars(messages);
  const originalEstimate = messageTokens(messages, options.model);
  let mode = options.previewMode ?? resolveCompressionMode(config, directive);
  const autoTriggered = options.previewMode === undefined
    && mode !== 'off'
    && (directive === 'default' || directive === 'on')
    && config.autoTriggerEstTokens !== undefined
    && originalEstimate >= config.autoTriggerEstTokens;
  if (autoTriggered) mode = 'aggressive';
  if (mode === 'off') {
    const stats = emptyStats(originalChars, originalEstimate, started);
    if (options.recordStats !== false) recordCompressionStats(mode, stats);
    persistRequestStats(options.requestId, options.sessionKey, stats, mode);
    return {
      messages,
      mode,
      cacheKey: compressionConfigFingerprint(config, mode),
      stats,
    };
  }

  const ledgerScope = `${options.model ?? ''}|${mode}`;
  const ledgerFrozen = findFrozenLedgerPrefix(messages, options.sessionKey, ledgerScope);
  const stableFrozen = stablePrefixIndexes(messages, config.prefixFreeze);
  for (const index of ledgerFrozen.frozenIndexes) stableFrozen.add(index);
  const cacheFrozen = new Set<number>();
  const cachePrefixLength = Math.max(0, Math.min(messages.length, options.cacheControlPrefixLength ?? 0));
  for (let index = 0; index < cachePrefixLength; index += 1) cacheFrozen.add(index);

  // Live-zone boundary: lossy engines only rewrite at/after this index when
  // liveZoneOnly is enabled. An explicit override in options wins; otherwise
  // compute the default from the message stream.
  const liveZoneStartIndex = options.liveZoneStartIndex
    ?? (config.liveZoneOnly ? computeLiveZoneStartIndex(messages) : undefined);

  const targetTokens = options.targetTokens
    ?? config.targetTokens
    ?? (
      autoTriggered
        ? Math.max(1, Math.floor(config.autoTriggerEstTokens! * 0.9))
        : undefined
    );
  // Tool-DEFINITION filtering runs as its own stage: it rewrites the tools
  // array (options.tools), not messages, so the message engines below never see
  // it. It is fail-open — a non-shrink or any throw leaves tools untouched.
  const toolCallOrigins = buildToolCallOrigins(messages);
  const toolSchema = runToolSchemaFilters(
    options.tools,
    messages,
    config,
    mode,
    {
      frozenMessageIndexes: new Set([...stableFrozen, ...cacheFrozen]),
      toolCallOrigins,
      ...(liveZoneStartIndex !== undefined ? { liveZoneStartIndex } : {}),
      ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
    },
    targetTokens,
  );

  let current = messages;
  for (const [index, seededMessage] of ledgerFrozen.seeded) {
    current = current.map((msg, idx) => (idx === index ? seededMessage : msg));
  }
  const stages: CompressionStageStats[] = [];
  const enginesApplied: string[] = [];
  const discardedByGate: string[] = [];

  for (const engine of getRegisteredEngines()) {
    if (!MODE_ENGINES[mode].has(engine.id)) continue;
    // Adaptive requests stop as soon as the requested ceiling is met. Manual
    // modes without a target still run their complete engine set.
    if (targetTokens && messageTokens(current, options.model) <= targetTokens) break;
    const engineConfig = config.engines[engine.id] ?? { enabled: true };
    if (!engineConfig.enabled) {
      stages.push({
        engine: engine.id,
        inputChars: messageChars(current),
        outputChars: messageChars(current),
        savedChars: 0,
        applied: false,
        discarded: 'disabled',
      });
      continue;
    }

    const inputChars = messageChars(current);
    try {
      const validated = engine.configSchema.safeParse({
        ...engineConfig,
        trustProjectFilters: config.trustProjectFilters,
      });
      if (!validated.success) throw new Error(`Invalid ${engine.id} configuration`);
      const frozenMessageIndexes = engine.lossless
        ? stableFrozen
        : new Set([...stableFrozen, ...cacheFrozen]);
      const result = engine.apply({
        messages: current,
        config: validated.data,
        context: {
          mode,
          tools: toolSchema.tools ?? options.tools,
          targetTokens,
          model: options.model,
          frozenMessageIndexes,
          toolCallOrigins: buildToolCallOrigins(current),
          ...(liveZoneStartIndex !== undefined && !engine.lossless
            ? { liveZoneStartIndex }
            : {}),
          ...(options.sessionKey ? { sessionKey: options.sessionKey } : {}),
        },
      });
      const outputChars = messageChars(result.messages);
      if (outputChars === inputChars) {
        stages.push({
          engine: engine.id,
          inputChars,
          outputChars,
          savedChars: 0,
          applied: false,
          discarded: 'unchanged',
          details: result.details,
        });
        continue;
      }
      const fidelity = checkFidelity(current, result.messages);
      if (!fidelity.accepted) {
        const discarded = fidelity.reason === 'inflation' ? 'inflation' : 'fidelity';
        if (discarded === 'fidelity') discardedByGate.push(engine.id);
        stages.push({
          engine: engine.id,
          inputChars,
          outputChars,
          savedChars: 0,
          applied: false,
          discarded,
          fidelity: {
            protectedTokenSurvival: fidelity.protectedTokenSurvival,
            numericLiteralsPreserved: fidelity.numericLiteralsPreserved,
            jsonKeySurvival: fidelity.jsonKeySurvival,
            diffHunksPreserved: fidelity.diffHunksPreserved,
            criticalLinesPreserved: fidelity.criticalLinesPreserved,
          },
          details: result.details,
        });
        continue;
      }
      current = result.messages;
      enginesApplied.push(engine.id);
      stages.push({
        engine: engine.id,
        inputChars,
        outputChars,
        savedChars: inputChars - outputChars,
        applied: true,
        fidelity: {
          protectedTokenSurvival: fidelity.protectedTokenSurvival,
          numericLiteralsPreserved: fidelity.numericLiteralsPreserved,
          jsonKeySurvival: fidelity.jsonKeySurvival,
          diffHunksPreserved: fidelity.diffHunksPreserved,
          criticalLinesPreserved: fidelity.criticalLinesPreserved,
        },
        details: result.details,
      });
    } catch {
      discardedByGate.push(engine.id);
      stages.push({
        engine: engine.id,
        inputChars,
        outputChars: inputChars,
        savedChars: 0,
        applied: false,
        discarded: 'exception',
      });
    }
  }

  const compressedChars = messageChars(current);
  // Count archive references embedded by lossy engines. Engines return
  // `details.archivedRefs` (array of ccr:<hash>) and `details.archivedChars`.
  const archivedRefs: string[] = [];
  let archivedChars = 0;
  for (const stage of stages) {
    if (!stage.details) continue;
    const refs = (stage.details as Record<string, unknown>).archivedRefs;
    if (Array.isArray(refs)) archivedRefs.push(...refs.map(String));
    const chars = (stage.details as Record<string, unknown>).archivedChars;
    if (typeof chars === 'number') archivedChars += chars;
  }

  const stats: CompressionRequestStats = {
    originalChars,
    compressedChars,
    estOriginalTokens: originalEstimate,
    estCompressedTokens: messageTokens(current, options.model),
    estSavedTokens: Math.max(0, originalEstimate - messageTokens(current, options.model)),
    enginesApplied,
    discardedByGate,
    durationMs: performance.now() - started,
    stages,
    archivedCount: archivedRefs.length,
    archivedChars,
    ...(toolSchema.stats ? { toolSchema: toolSchema.stats } : {}),
  };
  if (options.recordStats !== false) recordCompressionStats(mode, stats);
  persistRequestStats(options.requestId, options.sessionKey, stats, mode);
  recordMessageLedger(messages, current, options.sessionKey, ledgerScope);
  return {
    messages: current,
    mode,
    cacheKey: compressionConfigFingerprint(config, mode),
    stats,
    ...(toolSchema.tools ? { tools: toolSchema.tools } : {}),
  };
}

/**
 * Fail-open detection for tool-schema filtering: given the set of tool names
 * that were DROPPED from a filtered request and the tool calls the model just
 * produced, return whether the model invoked a dropped tool. When it did, the
 * filtered view was insufficient and the caller must re-dispatch once with the
 * client's FULL tool list. Bounded by the caller (one retry).
 */
export function droppedToolCalled(
  droppedNames: ReadonlySet<string>,
  toolCalls: Array<{ function?: { name?: string } }>,
): boolean {
  if (droppedNames.size === 0) return false;
  for (const call of toolCalls) {
    const name = call.function?.name;
    if (name && droppedNames.has(name)) return true;
  }
  return false;
}

export function formatCompressionHeader(result: CompressionResult): string {
  const archived = result.stats.archivedCount ? `; archived=${result.stats.archivedCount}` : '';
  return `${result.mode}; saved~=${result.stats.estSavedTokens}${archived}`;
}

export function _clearPrefixFreezeForTesting(): void {
  prefixOccurrences.clear();
}
