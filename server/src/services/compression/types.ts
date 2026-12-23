import type { ChatMessage, ChatToolDefinition } from '@freellmapi/shared/types.js';
import type { ZodTypeAny } from 'zod';

export const COMPRESSION_MODES = ['off', 'lossless', 'standard', 'aggressive'] as const;
export type CompressionMode = (typeof COMPRESSION_MODES)[number];
export type CompressionTarget = 'tool-results' | 'messages' | 'system';

export interface CompressionEngineConfig {
  enabled: boolean;
  [key: string]: unknown;
}

export interface CompressionConfig {
  mode: CompressionMode;
  engines: Record<string, CompressionEngineConfig>;
  autoTriggerEstTokens?: number;
  targetTokens?: number;
  trustProjectFilters: boolean;
  prefixFreeze: boolean;
  /** When true (default), lossy engines only rewrite messages at or after the
   * live zone boundary — the last user message and everything after it — so
   * historical turns stay byte-identical across multi-turn requests and the
   * upstream prompt-cache prefix is preserved. */
  liveZoneOnly: boolean;
}

export interface ToolCallOrigin {
  id: string;
  name: string;
  arguments: string;
  messageIndex: number;
}

export interface EngineContext {
  mode: CompressionMode;
  tools?: ChatToolDefinition[];
  targetTokens?: number;
  frozenMessageIndexes: ReadonlySet<number>;
  toolCallOrigins: ReadonlyMap<string, ToolCallOrigin>;
  /** First message index the lossy engines may rewrite. Indexes before this
   * are part of the stable multi-turn prefix and must stay byte-identical to
   * preserve upstream prompt-cache prefixes. Computed by the pipeline when
   * liveZoneOnly is enabled; undefined means "no live-zone restriction". */
  liveZoneStartIndex?: number;
  sessionKey?: string;
  /** Wire model used only to select a local tokenizer encoding. */
  model?: string;
}

export interface EngineInput {
  messages: ChatMessage[];
  config: CompressionEngineConfig;
  context: EngineContext;
}

export interface EngineOutput {
  messages: ChatMessage[];
  details?: Record<string, unknown>;
}

export interface CompressionEngine {
  id: string;
  priority: number;
  lossless: boolean;
  targets: CompressionTarget[];
  configSchema: ZodTypeAny;
  apply(input: EngineInput): EngineOutput;
}

/** A `tools` array transform. Unlike message engines, a schema filter rewrites
 * the request's tool-definition list rather than its messages, so it runs as
 * its own pipeline stage against `options.tools`. It is fail-open: any throw or
 * "inflation" (no net shrink) is discarded and the original tools array is
 * forwarded unchanged. */
export interface ToolSchemaFilterConfig {
  enabled: boolean;
  [key: string]: unknown;
}

export interface ToolSchemaFilterInput {
  messages: ChatMessage[];
  tools: ChatToolDefinition[];
  config: ToolSchemaFilterConfig;
  context: EngineContext;
}

export interface ToolSchemaFilterOutput {
  tools: ChatToolDefinition[];
  details?: Record<string, unknown>;
}

export interface ToolSchemaFilter {
  id: string;
  priority: number;
  configSchema: ZodTypeAny;
  apply(input: ToolSchemaFilterInput): ToolSchemaFilterOutput;
}

export interface CompressionStageStats {
  engine: string;
  inputChars: number;
  outputChars: number;
  savedChars: number;
  applied: boolean;
  discarded?: 'exception' | 'fidelity' | 'inflation' | 'disabled' | 'unchanged';
  fidelity?: {
    protectedTokenSurvival: number;
    numericLiteralsPreserved: boolean;
    jsonKeySurvival: number;
    diffHunksPreserved: boolean;
    criticalLinesPreserved: boolean;
  };
  details?: Record<string, unknown>;
}

export interface CompressionRequestStats {
  originalChars: number;
  compressedChars: number;
  estOriginalTokens: number;
  estCompressedTokens: number;
  estSavedTokens: number;
  enginesApplied: string[];
  discardedByGate: string[];
  durationMs: number;
  stages: CompressionStageStats[];
  /** Number of tool outputs archived via ccr during this pass. */
  archivedCount?: number;
  /** Total characters of archived tool output during this pass. */
  archivedChars?: number;
  /** Tool-schema filtering outcome for this pass, when the filter was eligible
   * (a tools array large enough to trigger). Absent when it never ran. */
  toolSchema?: ToolSchemaStats;
}

export interface ToolSchemaStats {
  /** Number of tool definitions sent by the client. */
  originalCount: number;
  /** Number of tool definitions forwarded upstream after filtering. */
  keptCount: number;
  /** Whether the filtered list was actually applied (vs. discarded). */
  applied: boolean;
  /** Reason the filtered list was not applied, when applied is false. */
  discarded?: 'exception' | 'inflation' | 'disabled' | 'under-threshold' | 'fidelity';
  /** Names of tool definitions removed from the forwarded list. */
  dropped: string[];
  /** Original tool-schema characters (JSON-serialized tools array). */
  originalChars: number;
  /** Forwarded tool-schema characters. */
  keptChars: number;
}

export interface CompressionResult {
  messages: ChatMessage[];
  mode: CompressionMode;
  cacheKey: string;
  stats: CompressionRequestStats;
  /** The tools array to forward upstream. Present only when a tool-schema
   * filter actually shrank the list; otherwise undefined, meaning "forward
   * options.tools unchanged". Callers must replace their tools with this when
   * defined. */
  tools?: ChatToolDefinition[];
}

export interface CompressRequestOptions {
  header?: string | string[];
  tools?: ChatToolDefinition[];
  config?: CompressionConfig;
  previewMode?: CompressionMode;
  targetTokens?: number;
  cacheControlPrefixLength?: number;
  recordStats?: boolean;
  /** First message index the lossy engines may rewrite. When omitted and
   * config.liveZoneOnly is true, the pipeline computes it as the index of the
   * last user message (with any trailing tool results for a tool-calling
   * assistant turn). */
  liveZoneStartIndex?: number;
  /** Session key to tag compression_archive rows for TTL isolation. */
  sessionKey?: string;
  /** The request id from the incoming HTTP request, for stats persistence. */
  requestId?: string;
  /** Wire model used only to select a local tokenizer encoding. */
  model?: string;
}
