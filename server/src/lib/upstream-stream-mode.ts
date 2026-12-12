// How a platform asks its upstream to stream (che.48).
//
// Some relay upstreams advertise a streaming endpoint but never deliver a
// content chunk: POST /v1/chat/completions with stream:true returns 200 +
// text/event-stream whose body is just `data: [DONE]` — zero content. The same
// request with stream:false answers normally. For those relays the only sane
// setting is 'whole': ask the upstream for a single non-streamed response and
// locally replay it as the SSE chunk stream the client asked for.
//
// Magpie solves the same problem with a per-provider stream=on|off flag; here
// it has two operator-controlled levels, mirroring models.upstream_api che.46:
//   - platform default: settings key 'agentrouter_stream_mode';
//   - per-model pin: models.stream_mode, editable on the model page and recorded
//     in model_overrides so a catalog sync cannot undo it. Row value wins.
// Only some of a roster's relays break at once (AgentRouter's gemini-4-* do,
// its gpt-6.x do not), so the row is what an operator normally sets.
import { getDb, getSetting } from '../db/index.js';

export type UpstreamStreamMode = 'ask' | 'whole';

/** Settings key holding the AgentRouter platform default stream mode. */
export const AGENTROUTER_STREAM_MODE_SETTING = 'agentrouter_stream_mode';

/** The default when nothing is stored: keep asking for a real stream. */
const DEFAULT_STREAM_MODE: UpstreamStreamMode = 'ask';

/** Platforms that honour a whole-request stream mode. Only AgentRouter's
 *  roster is known to host a relay whose SSE is broken. */
const PLATFORMS_WITH_STREAM_MODE = new Set(['agentrouter']);

function isUpstreamStreamMode(value: unknown): value is UpstreamStreamMode {
  return value === 'ask' || value === 'whole';
}

/** The stored platform stream mode, or the default. Setting → env → 'ask'. */
export function platformStreamMode(platform: string): UpstreamStreamMode {
  if (!PLATFORMS_WITH_STREAM_MODE.has(platform)) return DEFAULT_STREAM_MODE;
  let stored: string | undefined;
  try {
    stored = getSetting(AGENTROUTER_STREAM_MODE_SETTING);
  } catch {
    return DEFAULT_STREAM_MODE; // DB not ready (tests, early boot)
  }
  const env = platform === 'agentrouter' ? process.env.CHE_AGENTROUTER_STREAM_MODE : undefined;
  for (const raw of [stored, env]) {
    const value = raw?.trim().toLowerCase();
    if (isUpstreamStreamMode(value)) return value;
  }
  return DEFAULT_STREAM_MODE;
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

/** The stream mode (platform, modelId) resolves to: row pin, then platform. */
export function resolveStreamMode(platform: string, modelId: string): UpstreamStreamMode {
  if (!PLATFORMS_WITH_STREAM_MODE.has(platform)) return DEFAULT_STREAM_MODE;
  return pinnedStreamMode(platform, modelId) ?? platformStreamMode(platform);
}

/** The operator-facing view of a row: the pin itself, or null when the row
 *  follows the platform default. The model page renders this. */
export function pinnedStreamModeOf(platform: string, modelId: string): UpstreamStreamMode | null {
  return PLATFORMS_WITH_STREAM_MODE.has(platform) ? (pinnedStreamMode(platform, modelId) ?? null) : null;
}

/** Platforms that honour a per-model stream mode, for the dashboard's picker. */
export function supportsPerModelStreamMode(platform: string): boolean {
  return PLATFORMS_WITH_STREAM_MODE.has(platform);
}
