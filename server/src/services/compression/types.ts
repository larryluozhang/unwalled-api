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
}

export interface CompressionResult {
  messages: ChatMessage[];
  mode: CompressionMode;
  cacheKey: string;
  stats: CompressionRequestStats;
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
}
