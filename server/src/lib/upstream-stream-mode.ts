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
// it is a platform-level setting (AgentRouter is the known offender), not per
// model, so it lives alongside agentrouter_upstream_api (che.46).
import { getSetting } from '../db/index.js';

export type UpstreamStreamMode = 'ask' | 'whole';

/** Settings key holding the AgentRouter platform default stream mode. */
export const AGENTROUTER_STREAM_MODE_SETTING = 'agentrouter_stream_mode';

/** The default when nothing is stored: keep asking for a real stream. */
const DEFAULT_STREAM_MODE: UpstreamStreamMode = 'ask';

function isUpstreamStreamMode(value: unknown): value is UpstreamStreamMode {
  return value === 'ask' || value === 'whole';
}

/** The stored platform stream mode, or the default. Setting → env → 'ask'. */
export function platformStreamMode(platform: string): UpstreamStreamMode {
  if (platform !== 'agentrouter') return DEFAULT_STREAM_MODE;
  let stored: string | undefined;
  try {
    stored = getSetting(AGENTROUTER_STREAM_MODE_SETTING);
  } catch {
    return DEFAULT_STREAM_MODE; // DB not ready (tests, early boot)
  }
  const env = process.env.CHE_AGENTROUTER_STREAM_MODE;
  for (const raw of [stored, env]) {
    const value = raw?.trim().toLowerCase();
    if (isUpstreamStreamMode(value)) return value;
  }
  return DEFAULT_STREAM_MODE;
}

/** Platforms that honour a whole-request stream mode. Only AgentRouter's
 *  roster is known to host a relay whose SSE is broken. */
export function supportsWholeStreamMode(platform: string): boolean {
  return platform === 'agentrouter';
}
