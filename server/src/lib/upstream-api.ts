// Which upstream wire a model speaks — a DATA setting, not a code decision
// (che.46).
//
// Before this module the wire was decided by a platform guard: every
// 'agentrouter' model went to /v1/responses. That was true for the 2026-11-28
// roster, and false for the one that followed it: gemini-4-* answer only on
// /v1/chat/completions and answer "503 当前分组 core 下对于模型 X 无可用渠道" on
// responses, so every such model failed on every request and could only be
// fixed by editing source and shipping a new image.
//
// Two levels, both operator-controlled, neither needing a restart:
//   - platform default: settings key 'agentrouter_upstream_api' ('responses'
//     unless changed). AgentRouter is the only platform whose roster mixes the
//     two wires; every other platform keeps the plain chat path it always had.
//   - per-model pin: models.upstream_api ('chat' | 'responses'), editable on
//     the model page and recorded in model_overrides, so it survives catalog
//     syncs. Row value wins over the platform default.
//
// Resolution order for a requested model id: the pinned row first (catalog
// rows share scope ''), then the last-roster snapshot for custom endpoints
// pointed at the AgentRouter host, then the platform default.
import { getDb, getSetting } from '../db/index.js';

export type UpstreamApi = 'chat' | 'responses';

/** Settings key holding the AgentRouter platform default wire. */
export const AGENTROUTER_UPSTREAM_API_SETTING = 'agentrouter_upstream_api';

/** Whether the platform routes every model through one fixed wire (true =
 *  the value the platform guard always used), or lets each row choose. */
const PLATFORMS_WITH_PER_MODEL_WIRE = new Set(['agentrouter']);

function isUpstreamApi(value: unknown): value is UpstreamApi {
  return value === 'chat' || value === 'responses';
}

/** The stored platform default, or the wire the platform always used. */
export function platformDefaultUpstreamApi(platform: string): UpstreamApi {
  if (platform !== 'agentrouter') return 'chat';
  let stored: string | undefined;
  try {
    stored = getSetting(AGENTROUTER_UPSTREAM_API_SETTING);
  } catch {
    return 'responses'; // DB not ready (tests, early boot): keep the prior behavior
  }
  const env = platform === 'agentrouter' ? process.env.CHE_AGENTROUTER_UPSTREAM_API : undefined;
  for (const raw of [stored, env]) {
    const value = raw?.trim().toLowerCase();
    if (isUpstreamApi(value)) return value;
  }
  return 'responses';
}

/** models.upstream_api for the row backing (platform, modelId), if pinned. */
function pinnedUpstreamApi(platform: string, modelId: string): UpstreamApi | undefined {
  try {
    const row = getDb()
      .prepare("SELECT upstream_api FROM models WHERE platform = ? AND model_id = ? AND endpoint_scope = ''")
      .get(platform, modelId) as { upstream_api: string | null } | undefined;
    return isUpstreamApi(row?.upstream_api) ? row!.upstream_api as UpstreamApi : undefined;
  } catch {
    return undefined;
  }
}

/** The wire (platform, modelId) resolves to on `platform`. */
export function resolveUpstreamApi(platform: string, modelId: string): UpstreamApi {
  if (!PLATFORMS_WITH_PER_MODEL_WIRE.has(platform)) return 'chat';
  return pinnedUpstreamApi(platform, modelId) ?? platformDefaultUpstreamApi(platform);
}

/** The operator-facing view of a row: the pin itself, or null when the row
 *  follows the platform default. The model page renders this. */
export function pinnedUpstreamApiOf(platform: string, modelId: string): UpstreamApi | null {
  return PLATFORMS_WITH_PER_MODEL_WIRE.has(platform) ? (pinnedUpstreamApi(platform, modelId) ?? null) : null;
}

/** Platforms that honour a per-model wire, for the dashboard's picker. */
export function supportsPerModelUpstreamApi(platform: string): boolean {
  return PLATFORMS_WITH_PER_MODEL_WIRE.has(platform);
}

/** The platforms whose roster mixes more than one wire, as a plain array the
 *  settings route can echo back to the dashboard without leaking the module
 *  Set. Today only AgentRouter mixes /v1/responses and /v1/chat/completions;
 *  every other platform fixes to the plain chat path. */
export function multiProtocolPlatforms(): string[] {
  return [...PLATFORMS_WITH_PER_MODEL_WIRE];
}

/** The settings key holding the platform-default wire for `platform`. Only
 *  AgentRouter persists one today; a future multi-protocol platform would add
 *  its own key here. */
export function platformDefaultUpstreamApiSettingKey(platform: string): string {
  if (platform === 'agentrouter') return AGENTROUTER_UPSTREAM_API_SETTING;
  return `${platform}_upstream_api`;
}
