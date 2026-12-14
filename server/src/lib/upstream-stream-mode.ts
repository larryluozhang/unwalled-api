// How an API key asks its upstream to stream (che.49).
//
// Some relay upstreams answer stream:true with a 200 whose SSE body is just
// `data: [DONE]` — zero content chunks — while the same request with
// stream:false answers normally. Whole mode asks upstream in one piece and
// replays the result as chunks.
//
// Magpie solves this with a per-provider StreamOff; this repo mirrors that by
// storing the mode on the api_keys row rather than a platform-wide settings
// key. The per-model pin is this repo's additive override: an operator who
// needs to switch a single model while the key keeps streaming sets
// models.stream_mode, and that row wins over the key. All platforms honour the
// mode, so there is no platform gate — a relay that breaks later on any
// platform is covered without a code change.
import { getDb } from '../db/index.js';

export type UpstreamStreamMode = 'ask' | 'whole';

/** The default when nothing is stored: keep asking for a real stream. */
const DEFAULT_STREAM_MODE: UpstreamStreamMode = 'ask';

function isUpstreamStreamMode(value: unknown): value is UpstreamStreamMode {
  return value === 'ask' || value === 'whole';
}

/** models.stream_mode for the row backing (platform, modelId), if pinned. */
function pinnedStreamMode(platform: string, modelId: string): UpstreamStreamMode | undefined {
  try {
    const row = getDb()
      .prepare("SELECT stream_mode FROM models WHERE platform = ? AND model_id = ? AND endpoint_scope = ''")
      .get(platform, modelId) as { stream_mode: string | null } | undefined;
    return isUpstreamStreamMode(row?.stream_mode) ? row!.stream_mode as UpstreamStreamMode : undefined;
  } catch {
    return undefined;
  }
}

/** The stream mode (platform, modelId) resolves to: model pin, then key row. */
export function resolveStreamMode(
  platform: string,
  modelId: string,
  keyStreamMode?: string | null,
): UpstreamStreamMode {
  return (
    pinnedStreamMode(platform, modelId) ??
    (isUpstreamStreamMode(keyStreamMode) ? keyStreamMode : DEFAULT_STREAM_MODE)
  );
}

/** The operator-facing view of a row: the pin itself, or null when the row
 *  follows the key default. The model page renders this. */
export function pinnedStreamModeOf(platform: string, modelId: string): UpstreamStreamMode | null {
  return pinnedStreamMode(platform, modelId) ?? null;
}

/** Whether per-model stream-mode pins are honoured. Always true: the mode
 *  lives on the key row and any platform can carry a pin, so the dashboard's
 *  picker is not gated per platform. */
export function supportsPerModelStreamMode(_platform: string): boolean {
  return true;
}
