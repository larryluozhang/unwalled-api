import type {
  ChatMessage,
  ChatCompletionResponse,
  ChatCompletionChunk,
  ChatToolCall,
  Platform,
} from '@freellmapi/shared/types.js';
import { BaseProvider, providerHttpError, type CompletionOptions, type KeyValidationResult } from './base.js';
import { extendedBodyParams, resolveMaxTokens } from '../lib/sampling-params.js';
import { rescueInlineToolCalls } from '../lib/tool-call-rescue.js';
import { extractThinkFromMessage } from '../lib/think-tags.js';
import { repairToolArguments, toolSchemaMap } from '../lib/tool-args.js';
import { invalidToolCallReasons, isToolArgumentValidationEnabled } from '../lib/tool-validate.js';
import { recordQuotaObservationsFromResponse, type QuotaObservationContext } from '../services/provider-quota.js';
import { providerTimeoutMs } from '../lib/provider-timeout.js';
import { adaptiveTimeoutMs } from '../lib/adaptive-timeout.js';
import { isAbortLikeError } from '../lib/error-classify.js';
import { contentToString } from '../lib/content.js';
import {
  buildResponsesBody,
  normalizeResponsesToChat,
  responsesFinishReason,
  responsesUsageOf,
  usesResponsesUpstream,
  type ResponsesResult,
} from '../lib/responses-upstream.js';
import { streamStallTimeoutMs } from '../lib/provider-timeout.js';
import { resolveUpstreamApi } from '../lib/upstream-api.js';
import { resolveStreamMode } from '../lib/upstream-stream-mode.js';
import { wholeToChunks } from '../lib/whole-to-chunks.js';

/** Hosts that ARE Moonshot's OpenAI-compatible API (api.moonshot.ai,
 * api.moonshot.cn, api.kimi.com and their subdomains). */
const MOONSHOT_HOST_SUFFIXES = ['moonshot.ai', 'moonshot.cn', 'kimi.com'];

/**
 * Whether a base URL points at Moonshot's own API. Moonshot documents an
 * assistant-message `partial: true` prefill flag that no other OpenAI-compatible
 * upstream understands, and there is no built-in moonshot platform — Kimi
 * models are otherwise served by Groq, Cloudflare, OpenRouter, Hugging Face,
 * Ollama, ... — so the flag is gated on the endpoint host, never on the model
 * id. Returns false for anything that does not parse as a URL. (#1038)
 */
export function isMoonshotEndpoint(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return MOONSHOT_HOST_SUFFIXES.some((d) => host === d || host.endsWith(`.${d}`));
}

/**
 * Generic provider for platforms that use an OpenAI-compatible API.
 * Covers: Groq, Cerebras, NVIDIA NIM, Mistral, OpenRouter,
 * GitHub Models, Fireworks AI.
 */
export class OpenAICompatProvider extends BaseProvider {
  readonly platform: Platform;
  readonly name: string;
  /** Fixed upstream base URL. Public so the registry can derive the model
   * catalog route for any OpenAI-compatible platform (providers/index.ts
   * defaultModelsUrlFor). */
  readonly baseUrl: string;
  private readonly extraHeaders: Record<string, string>;
  private readonly validateUrl?: string;
  /** Per-provider HTTP timeout override. OpenAI-compatible gateways often buffer
   * non-streaming responses until generation completes, and reasoning models can
   * take >15s before first byte. Default 60000. */
  private readonly timeoutMs: number;
  /** NVIDIA NIM models reject any request that permits parallel tool calls with
   * `400 This model only supports single tool-calls at once!`. When set, pin
   * parallel_tool_calls to false whenever tools are in play. See issue #255. */
  private readonly forceSingleToolCall: boolean;
  /** True only for a custom endpoint whose host is Moonshot's own API; see
   * isMoonshotEndpoint(). Gates the assistant `partial` prefill flag (#1038). */
  private readonly forwardsPartial: boolean;
  private readonly isKimiCodingEndpoint: boolean;

  constructor(opts: {
    platform: Platform;
    name: string;
    baseUrl: string;
    extraHeaders?: Record<string, string>;
    validateUrl?: string;
    timeoutMs?: number;
    keyless?: boolean;
    forceSingleToolCall?: boolean;
  }) {
    super();
    this.platform = opts.platform;
    this.name = opts.name;
    this.baseUrl = opts.baseUrl;
    this.extraHeaders = opts.extraHeaders ?? {};
    this.validateUrl = opts.validateUrl;
    // PROVIDER_TIMEOUT_<PLATFORM> wins over the registration default (#547).
    this.timeoutMs = providerTimeoutMs(opts.platform, opts.timeoutMs ?? 60_000);
    this.keyless = opts.keyless ?? false;
    this.forceSingleToolCall = opts.forceSingleToolCall ?? false;
    this.forwardsPartial = opts.platform === 'custom' && isMoonshotEndpoint(opts.baseUrl);
    this.isKimiCodingEndpoint = opts.platform === 'custom' && this.forwardsPartial
      && new URL(opts.baseUrl).hostname.toLowerCase() === 'api.kimi.com';
  }

  /** Resolve the parallel_tool_calls flag to send upstream. For providers that
   * only accept single tool calls (NVIDIA NIM), force `false` whenever tools are
   * present so the model never tries to emit two at once and 400s; otherwise pass
   * the caller's value through unchanged. See issue #255. */
  private resolveParallelToolCalls(options?: CompletionOptions): boolean | undefined {
    if (this.forceSingleToolCall && options?.tools && options.tools.length > 0) return false;
    return options?.parallel_tool_calls;
  }

  /** Some providers (Groq especially) reject a model's tool call with a 400
   * `tool_use_failed` when the model emitted it as inline DIALECT TEXT
   * (`<function=NAME{...}</function>`, Hermes/Qwen XML, etc.) that the provider's
   * own parser couldn't convert — but they hand back the raw text in
   * `error.failed_generation`. Weaker tool models (e.g. groq llama-3.3-70b) hit
   * this constantly, dead-ending an agent's whole turn even though the call is
   * perfectly recoverable. Reuse the same inline-dialect rescue the proxy already
   * applies to streamed text: parse `failed_generation` into structured
   * tool_calls so the turn succeeds instead of failing over (or exhausting the
   * chain when every enabled tool model behaves the same way). See issue #264. */
  private rescueFailedGeneration(errBody: unknown, options?: CompletionOptions): ChatToolCall[] | null {
    const failed = (errBody as { error?: { failed_generation?: unknown } })?.error?.failed_generation;
    if (typeof failed !== 'string' || failed.length === 0) return null;
    const toolNames = new Set((options?.tools ?? []).map(t => t.function.name));
    if (toolNames.size === 0) return null;
    const rescue = rescueInlineToolCalls(failed, toolNames);
    if (!rescue.detected || !rescue.calls?.length) return null;
    const schemas = toolSchemaMap(options?.tools);
    const rescued = rescue.calls.map((c, i) => ({
      id: `call_rescued_${i + 1}`,
      type: 'function' as const,
      function: { name: c.name, arguments: repairToolArguments(c.arguments, schemas.get(c.name)) },
    }));
    // Opt-in schema verdict. A rescue that produces schema-invalid arguments
    // has turned the provider's 400 into a "success" the client cannot use, so
    // decline it instead: the original upstream error propagates and the loop
    // fails over exactly as it did before the rescue existed. Declining is the
    // right shape here rather than throwing our own error — we are inside the
    // provider's error path already.
    if (isToolArgumentValidationEnabled() && invalidToolCallReasons(rescued, schemas).length > 0) {
      return null;
    }
    return rescued;
  }

  /** Extract the useful text from an upstream error body. Most providers put it
   * at error.message, but NVIDIA NIM answers RFC7807-style ({"title": ...,
   * "detail": "Function id '...': DEGRADED function cannot be invoked"}) — the
   * old error.message-only read collapsed that to "Bad Request", so neither the
   * logs nor the error classifier could ever see the DEGRADED marker (#522). */
  private upstreamErrorText(errBody: unknown, res: Response): string {
    const e = errBody as { error?: { message?: unknown }; detail?: unknown; title?: unknown };
    if (typeof e?.error?.message === 'string' && e.error.message) return e.error.message;
    if (typeof e?.detail === 'string' && e.detail) return e.detail;
    if (typeof e?.title === 'string' && e.title) return e.title;
    return res.statusText;
  }

  /** Keyless providers (Kilo's anonymous free tier) must send NO Authorization
   * header — a stored sentinel like `Bearer no-key` could be treated as an
   * invalid key. Everyone else sends the bearer as usual. */
  private authHeader(apiKey: string): Record<string, string> {
    return this.keyless ? {} : { 'Authorization': `Bearer ${apiKey}` };
  }

  /** Requesty's Leanstral route rejects greedy sampling when temperature=0.
   * Omitting that value and supplying a neutral top_p keeps the caller's intent
   * deterministic enough while using the provider's supported sampling path. */
  protected samplingForModel(modelId: string, options?: CompletionOptions): {
    temperature: number | undefined;
    topP: number | undefined;
  } {
    // Kimi Code's coding model accepts only temperature=1 (its API rejects
    // classifier requests that ask for greedy decoding with a 400). Scope this
    // to the exact model on the official endpoint, not k3.1-pro or other relays.
    if (this.isKimiCodingEndpoint && modelId === 'kimi-for-coding') {
      return { temperature: 1, topP: options?.top_p };
    }
    if (
      this.platform === 'requesty' &&
      modelId === 'mistral/leanstral-1-5' &&
      options?.temperature === 0
    ) {
      return { temperature: undefined, topP: options.top_p ?? 1 };
    }
    return { temperature: options?.temperature, topP: options?.top_p };
  }

  /**
   * OpenAI-compatible endpoints that are strict about unknown nested fields:
   * Mistral returns 422 for provider-private replay fields, Groq rejects
   * assistant `reasoning_content` with 400 (verified in production, #1070),
   * and Cerebras rejects it too — `property 'messages.N.assistant.
   * reasoning_content' is unsupported` (confirmed via vercel/ai#15042 and
   * opencode#26762, and by Cerebras' own docs, which use a `reasoning` field
   * instead). Other gateways ignore the fields, so keep the OpenAI wire
   * shape but strip our internal reasoning / thought-signature extensions
   * before sending to these platforms.
   */
  private static readonly STRICT_PLATFORMS = new Set(['mistral', 'groq', 'cerebras']);
  private messagesForPlatform(messages: ChatMessage[], modelId: string): ChatMessage[] {
    if (OpenAICompatProvider.STRICT_PLATFORMS.has(this.platform)) {
      // Rebuild every message from a whitelist of keys, so `partial` and the
      // reasoning extensions never reach these platforms.
      return messages.map((m) => {
        if (m.role === 'assistant') {
          return {
            role: m.role,
            content: m.content,
            ...(m.name ? { name: m.name } : {}),
            ...(m.tool_calls && m.tool_calls.length > 0 ? {
              tool_calls: m.tool_calls.map((tc) => ({
                id: tc.id,
                type: tc.type,
                function: {
                  name: tc.function.name,
                  arguments: tc.function.arguments,
                },
              })),
            } : {}),
          };
        }
        if (m.role === 'tool') {
          return {
            role: m.role,
            content: m.content,
            ...(m.tool_call_id ? { tool_call_id: m.tool_call_id } : {}),
            ...(m.name ? { name: m.name } : {}),
          };
        }
        return {
          role: m.role,
          content: m.content,
          ...(m.name ? { name: m.name } : {}),
        };
      });
    }

    // Moonshot's assistant `partial` prefill flag only survives to the wire
    // when this provider IS Moonshot's own API (a custom endpoint on a
    // Moonshot/Kimi host). Every other OpenAI-compatible gateway — including
    // the ones that serve Kimi models, like Groq, Cloudflare or OpenRouter —
    // gets it stripped, since strict upstreams 400/422 on unknown message keys
    // and the rest would ignore it anyway. (#1038)
    const sanitized = this.forwardsPartial ? messages : messages.map((m) => {
      if (m.role === 'assistant' && m.partial !== undefined) {
        const { partial: _partial, ...rest } = m;
        return rest;
      }
      return m;
    });

    // Qwen3.8-Flash-Next accepts exactly one system message, and only at index
    // zero. Profiles can prepend a gateway system prompt to a client's own
    // system message, so coalesce every system instruction before dispatch
    // instead of letting an otherwise valid request fail upstream.
    if (this.platform === 'radeon' && modelId === 'Qwen3.8-Flash-Next') {
      const systems = sanitized.filter(m => m.role === 'system');
      if (systems.length === 1 && sanitized[0]?.role === 'system') return sanitized;
      const systemText = systems.map(m => contentToString(m.content)).filter(Boolean).join('\n\n');
      const rest = sanitized.filter(m => m.role !== 'system');
      return systemText ? [{ role: 'system', content: systemText }, ...rest] : rest;
    }

    return sanitized;
  }

  /** Whether THIS request must go to the upstream Responses API instead of
   * chat/completions. Operator-controlled per platform default and per model
   * pin (lib/upstream-api.ts, che.46): AgentRouter's roster mixes both wires —
   * gpt-6.x answers only on responses, gemini-4-* only on chat — so the wire is
   * a stored setting rather than a platform guard. A custom endpoint on that
   * same host keeps the historical model-id snapshot as its fallback. */
  private routesThroughResponses(modelId: string): boolean {
    if (this.platform === 'custom') {
      return usesResponsesUpstream(this.baseUrl, this.platform, modelId);
    }
    return resolveUpstreamApi(this.platform, modelId) === 'responses';
  }

  async chatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): Promise<ChatCompletionResponse> {
    if (this.routesThroughResponses(modelId)) {
      return this.responsesCompletion(apiKey, messages, modelId, options, quotaContext);
    }
    const sampling = this.samplingForModel(modelId, options);
    const res = await this.fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        ...this.authHeader(apiKey),
        'Content-Type': 'application/json',
        ...this.extraHeaders,
      },
      body: JSON.stringify({
        model: modelId,
        messages: this.messagesForPlatform(messages, modelId),
        temperature: sampling.temperature,
        max_tokens: resolveMaxTokens(this.platform, options?.max_tokens),
        top_p: sampling.topP,
        stop: options?.stop,
        tools: options?.tools,
        tool_choice: options?.tool_choice,
        parallel_tool_calls: this.resolveParallelToolCalls(options),
        ...extendedBodyParams(this.platform, options, { allowMaxEffort: isMoonshotEndpoint(this.baseUrl) }),
      }),
      // 'request' bounds: the deadline covers the body read too, so a 200
      // whose body hangs aborts instead of stalling res.json() forever.
    }, options?.timeoutMs ?? adaptiveTimeoutMs(this.platform, modelId, this.timeoutMs), { signal: options?.signal, timeoutBounds: 'request', modelId });

    recordQuotaObservationsFromResponse(res, {
      platform: this.platform,
      keyId: quotaContext?.keyId,
      providerAccountId: quotaContext?.providerAccountId,
      modelId,
      quotaPoolKey: quotaContext?.quotaPoolKey,
      endpoint: 'chat/completions',
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const rescued = this.rescueFailedGeneration(err, options);
      if (rescued) {
        console.log(`[${this.name}] Rescued ${rescued.length} inline tool call(s) from a ${res.status} tool_use_failed (#264)`);
        const out: ChatCompletionResponse = {
          id: `chatcmpl-rescued-${Date.now()}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: modelId,
          choices: [{ index: 0, message: { role: 'assistant', content: null as unknown as string, tool_calls: rescued }, finish_reason: 'tool_calls' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        };
        out._routed_via = { platform: this.platform, model: modelId };
        return out;
      }
      // che.42: strict relays 400 with "messages[N].content: Field required"
      // when a forwarded message lacks a content key. Dump the message shapes
      // (role / has content / content type / tool_calls count) so the offending
      // message can be identified from the log without body persistence.
      const errMsg = typeof (err as { error?: { message?: unknown } })?.error?.message === 'string'
        ? (err as { error?: { message?: string } }).error!.message!
        : '';
      if (process.env.CHE_DEBUG_400 === '1' || res.status === 400 || /content|Field required|messages\[\d+\]/i.test(errMsg)) {
        try {
          const _bad = (messages as unknown as Array<Record<string, unknown>>).map((m, i) => ({
            i,
            role: m.role,
            hasContent: Object.prototype.hasOwnProperty.call(m, 'content'),
            ct: Array.isArray(m.content) ? `array:${m.content.length}` : typeof m.content,
            tc: Array.isArray(m.tool_calls) ? m.tool_calls.length : 0,
          })).filter(x => !x.hasContent);
          if (_bad.length) console.error(`[debug400] ${this.platform} missing-content:`, JSON.stringify(_bad.slice(0, 10)));
        } catch (_e) { /* nothing to dump */ }
      }
      throw providerHttpError(res, `${this.name} API error ${res.status}: ${this.upstreamErrorText(err, res)}`, err);
    }

    let data: ChatCompletionResponse;
    let parseErr: unknown;
    try {
      data = await res.json() as ChatCompletionResponse;
    } catch (err) {
      // An aborted body read (per-attempt deadline, client disconnect) is not
      // a malformed body — rethrow so it keeps its abort classification
      // instead of reading as a "non-OpenAI-compatible endpoint" below.
      if (isAbortLikeError(err)) throw err;
      parseErr = err;
      data = undefined as unknown as ChatCompletionResponse;
    }
    if (!data) {
      // A 200 whose body isn't a single JSON document. Two distinct causes:
      //   (1) base URL points at a non-OpenAI-compatible API (Ollama's native
      //       NDJSON /api endpoints, llama.cpp's non-/v1 server, etc., #189).
      //       Typical signals: Content-Type is application/x-ndjson or
      //       text/event-stream; parser sees a SECOND JSON object after the
      //       first one ends ("Unexpected non-whitespace character after JSON
      //       at position <n> (line <n> column <n>)") where <n> sits inside
      //       the whitespace between two valid JSON documents.
      //   (2) the upstream connection was cut short mid-response — most often
      //       Cloudflare's 600-second edge idle keepalive dropping a slow
      //       free-tier queue (Kilo provider, NVIDIA nemotron / Poolside
      //       Laguna models on Cloudflare-fronted upstreams). Signals: body
      //       ends inside a string or mid-token, parser sees
      //       "Unexpected end of JSON input"; Content-Type is application/json
      //       (CF proxies it transparently); latency_ms ≈ 600000.
      // Without this split every Cloudflare-truncated request was logged as
      // "endpoint is not OpenAI-compatible", which sent operators chasing a
      // base-URL config bug that doesn't exist (#430).
      const msg = parseErr instanceof Error ? parseErr.message : String(parseErr);
      const contentType = (res.headers?.get?.('content-type') ?? '').toLowerCase();
      const looksLikeNdjson = /ndjson|text\/event-stream|x-ndjson/.test(contentType);
      const looksLikeJson = /application\/json/.test(contentType);
      // Truncation = body parsed cleanly until mid-stream EOF/mid-token garbage.
      // Only attribute it to a CDN keepalive when the upstream claims to be
      // sending JSON (Content-Type: application/json). Without that hint,
      // the parser is more likely choking on NDJSON, native API output, or
      // HTML — all "wrong endpoint" cases. This is the safe default.
      const looksTruncated =
        /Unexpected end of JSON input/.test(msg) ||
        (/Unexpected non-whitespace character after JSON at position/.test(msg) && looksLikeJson && !looksLikeNdjson);
      if (looksTruncated) {
        throw new Error(
          `${this.name} returned 200 but the response body was truncated mid-stream ` +
          `(likely an idle-keepalive timeout at an upstream proxy or CDN, e.g. Cloudflare's ` +
          `600s edge limit). Retry, or switch to a faster model/upstream.`,
        );
      }
      throw new Error(
        `${this.name} returned 200 with a non-JSON body — the endpoint is not OpenAI-compatible. ` +
        `Check the base URL (for Ollama use http://host:11434/v1, for llama.cpp/vLLM/LM Studio the /v1 path).`,
      );
    }
    normalizeChoices(data);
    data._routed_via = { platform: this.platform, model: modelId };
    return data;
  }

  async *streamChatCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): AsyncGenerator<ChatCompletionChunk> {
    // whole-request stream mode (che.48): some relay upstreams advertise a
    // streaming endpoint that never delivers content chunks, but answer a
    // plain non-streamed request fine. In that mode ask for the whole response
    // through the same chatCompletion() this instance already uses for the
    // non-streaming path — it owns wire selection, message cleanup,
    // normalizeChoices and the _routed_via + quota observations — and replay it
    // as the chunk stream the caller asked for. chatCompletion() never sends
    // stream_options, so we cannot leak one upstream.
    if (resolveStreamMode(this.platform, modelId, options?.keyStreamMode) === 'whole') {
      const data = await this.chatCompletion(apiKey, messages, modelId, options, quotaContext);
      yield* wholeToChunks(data, modelId);
      return;
    }
    if (this.routesThroughResponses(modelId)) {
      yield* this.streamResponsesCompletion(apiKey, messages, modelId, options, quotaContext);
      return;
    }
    const sampling = this.samplingForModel(modelId, options);
    const res = await this.fetchWithTimeout(`${this.baseUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        ...this.authHeader(apiKey),
        'Content-Type': 'application/json',
        ...this.extraHeaders,
      },
      body: JSON.stringify({
        model: modelId,
        messages: this.messagesForPlatform(messages, modelId),
        temperature: sampling.temperature,
        max_tokens: resolveMaxTokens(this.platform, options?.max_tokens),
        top_p: sampling.topP,
        stop: options?.stop,
        tools: options?.tools,
        tool_choice: options?.tool_choice,
        parallel_tool_calls: this.resolveParallelToolCalls(options),
        ...extendedBodyParams(this.platform, options, { allowMaxEffort: isMoonshotEndpoint(this.baseUrl) }),
        stream: true,
        stream_options: options?.stream_options,
      }),
      // Default 'headers' bounds: the deadline dies at response headers, and
      // the client signal + stall watchdog own the stream from there.
    }, options?.timeoutMs ?? adaptiveTimeoutMs(this.platform, modelId, this.timeoutMs), { signal: options?.signal, modelId });

    recordQuotaObservationsFromResponse(res, {
      platform: this.platform,
      keyId: quotaContext?.keyId,
      providerAccountId: quotaContext?.providerAccountId,
      modelId,
      quotaPoolKey: quotaContext?.quotaPoolKey,
      endpoint: 'chat/completions',
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      const rescued = this.rescueFailedGeneration(err, options);
      if (rescued) {
        console.log(`[${this.name}] Rescued ${rescued.length} inline tool call(s) from a ${res.status} tool_use_failed (stream, #264)`);
        const base = { id: `chatcmpl-rescued-${Date.now()}`, object: 'chat.completion.chunk' as const, created: Math.floor(Date.now() / 1000), model: modelId };
        yield { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };
        yield { ...base, choices: [{ index: 0, delta: { tool_calls: rescued.map((c, i) => ({ index: i, ...c })) as unknown as ChatToolCall[] }, finish_reason: null }] };
        yield { ...base, choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] };
        return;
      }
      throw providerHttpError(res, `${this.name} API error ${res.status}: ${this.upstreamErrorText(err, res)}`, err);
    }

    // First-byte grace (#584): the same chat timeout that bounded the headers
    // also budgets the first stream read — NIM-style providers send SSE
    // headers instantly, then prefill long prompts for minutes.
    yield* this.readSseStream(res, { firstByteTimeoutMs: options?.timeoutMs ?? adaptiveTimeoutMs(this.platform, modelId, this.timeoutMs) });
  }

  /** Build the upstream Responses request body from chat options (the subset
   * both wires share; `stop` has no Responses equivalent and is dropped). */
  private responsesBody(messages: ChatMessage[], modelId: string, options?: CompletionOptions, stream?: boolean): Record<string, unknown> {
    const sampling = this.samplingForModel(modelId, options);
    const body = buildResponsesBody(messages, modelId, {
      temperature: sampling.temperature,
      max_tokens: resolveMaxTokens(this.platform, options?.max_tokens),
      top_p: sampling.topP,
      tools: options?.tools,
      tool_choice: options?.tool_choice,
      parallel_tool_calls: this.resolveParallelToolCalls(options),
      response_format: options?.response_format as { type: string; json_schema?: { name?: string; strict?: boolean; schema?: Record<string, unknown> } } | undefined,
    });
    if (stream) body.stream = true;
    return body;
  }

  /** Non-streaming call against the upstream Responses API, normalized back
   * into ChatCompletionResponse (mirrors providers/sail.ts, minus the
   * background-submit/poll cycle — AgentRouter answers synchronously). */
  private async responsesCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): Promise<ChatCompletionResponse> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        ...this.authHeader(apiKey),
        'Content-Type': 'application/json',
        ...this.extraHeaders,
      },
      body: JSON.stringify(this.responsesBody(messages, modelId, options)),
    }, options?.timeoutMs ?? adaptiveTimeoutMs(this.platform, modelId, this.timeoutMs), { signal: options?.signal, timeoutBounds: 'request', modelId });

    recordQuotaObservationsFromResponse(res, {
      platform: this.platform,
      keyId: quotaContext?.keyId,
      providerAccountId: quotaContext?.providerAccountId,
      modelId,
      quotaPoolKey: quotaContext?.quotaPoolKey,
      endpoint: 'responses',
    });

    const errBody = res.ok ? null : await res.json().catch(() => ({}));
    if (!res.ok) {
      throw providerHttpError(res, `${this.name} API error ${res.status}: ${this.upstreamErrorText(errBody, res)}`, errBody);
    }
    const data = await (res.json() as Promise<ResponsesResult>).catch(async (err) => {
      if (isAbortLikeError(err)) throw err;
      throw new Error(`${this.name} returned 200 with a non-JSON body on /responses`);
    });
    if (data.error && (data.status === 'failed' || data.status === 'cancelled')) {
      throw new Error(`${this.name} response failed: ${data.error.message ?? data.status}`);
    }
    return normalizeResponsesToChat(data, modelId, this.platform, () => this.makeId());
  }

  /** Streaming call against the upstream Responses API: translates Responses
   * SSE events (output_text.delta / function_call argument deltas /
   * response.completed|incomplete|failed) into ChatCompletionChunks with the
   * same stall/first-byte watchdog semantics as the chat SSE reader. Ends
   * without a terminal event are a truncated generation and throw, matching
   * readSseStream's abrupt-EOF contract. */
  private async *streamResponsesCompletion(
    apiKey: string,
    messages: ChatMessage[],
    modelId: string,
    options?: CompletionOptions,
    quotaContext?: QuotaObservationContext,
  ): AsyncGenerator<ChatCompletionChunk> {
    const res = await this.fetchWithTimeout(`${this.baseUrl}/responses`, {
      method: 'POST',
      headers: {
        ...this.authHeader(apiKey),
        'Content-Type': 'application/json',
        ...this.extraHeaders,
      },
      body: JSON.stringify(this.responsesBody(messages, modelId, options, true)),
    }, options?.timeoutMs ?? adaptiveTimeoutMs(this.platform, modelId, this.timeoutMs), { signal: options?.signal, modelId });

    recordQuotaObservationsFromResponse(res, {
      platform: this.platform,
      keyId: quotaContext?.keyId,
      providerAccountId: quotaContext?.providerAccountId,
      modelId,
      quotaPoolKey: quotaContext?.quotaPoolKey,
      endpoint: 'responses',
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw providerHttpError(res, `${this.name} API error ${res.status}: ${this.upstreamErrorText(err, res)}`, err);
    }

    const reader = res.body?.getReader();
    if (!reader) throw new Error(`${this.name} returned no response body on /responses`);

    const chatTimeoutMs = options?.timeoutMs ?? adaptiveTimeoutMs(this.platform, modelId, this.timeoutMs);
    const stallMs = streamStallTimeoutMs(this.platform);
    const firstByteMs = this.firstByteBudgetMs(chatTimeoutMs, stallMs);
    const base = { id: this.makeId(), object: 'chat.completion.chunk' as const, created: Math.floor(Date.now() / 1000), model: modelId };
    yield { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };

    const decoder = new TextDecoder();
    let buffer = '';
    let awaitingFirstByte = true;
    // function_call item ids → the chat tool_call index they stream under.
    const toolIndexes = new Map<string, number>();
    let toolCount = 0;
    let terminal = false;
    // Abort-like errors keep their own classification (client disconnect /
    // hedge) by passing through untouched.
    try {
      while (true) {
        const { done, value } = awaitingFirstByte
          ? await this.readWithStallTimeout(() => reader.read(), firstByteMs, this.firstByteTimeoutMessage(firstByteMs))
          : await this.readWithStallTimeout(() => reader.read(), stallMs);
        awaitingFirstByte = false;
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed.startsWith('data:')) continue;
          const data = trimmed.slice(5).replace(/^ /, '');
          if (data === '[DONE]') { terminal = true; return; }
          let event: Record<string, any>;
          try {
            event = JSON.parse(data) as Record<string, any>;
          } catch {
            continue; // malformed frame — skipped, matching readSseFrames
          }
          const type = event?.type as string | undefined;
          if (type === 'response.output_text.delta' && typeof event.delta === 'string' && event.delta.length > 0) {
            yield { ...base, choices: [{ index: 0, delta: { content: event.delta }, finish_reason: null }] };
          } else if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
            const index = toolCount++;
            if (typeof event.item.id === 'string') toolIndexes.set(event.item.id, index);
            yield {
              ...base,
              choices: [{
                index: 0,
                delta: {
                  // OpenAI streaming deltas carry a positional `index` and
                  // partial function fields — cast, mirroring the rescue path.
                  tool_calls: [{
                    index,
                    id: typeof event.item.call_id === 'string' ? event.item.call_id : (event.item.id as string),
                    type: 'function',
                    function: { name: typeof event.item.name === 'string' ? event.item.name : '', arguments: '' },
                  }] as unknown as ChatToolCall[],
                },
                finish_reason: null,
              }],
            };
          } else if (type === 'response.function_call_arguments.delta' && typeof event.delta === 'string' && event.delta.length > 0) {
            const index = toolIndexes.get(typeof event.item_id === 'string' ? event.item_id : '') ?? Math.max(0, toolCount - 1);
            yield {
              ...base,
                choices: [{ index: 0, delta: { tool_calls: [{ index, function: { arguments: event.delta } }] as unknown as ChatToolCall[] }, finish_reason: null }],
            };
          } else if (type === 'response.completed' || type === 'response.incomplete') {
            terminal = true;
            const toolCalls = (event.response?.output ?? []).filter((i: { type?: string }) => i?.type === 'function_call');
            yield {
              ...base,
              choices: [{ index: 0, delta: {}, finish_reason: responsesFinishReason(event.response ?? {}, toolCalls.length) }],
            };
            if (event.response?.usage) {
              yield { ...base, choices: [], usage: responsesUsageOf(event.response.usage) };
            }
            return;
          } else if (type === 'response.failed') {
            throw new Error(`${this.name} response failed: ${event.response?.error?.message ?? 'upstream reported response.failed'}`);
          }
        }
      }
      if (!terminal) {
        // Abrupt EOF without a terminal event — a truncated generation, not a
        // completion (mirrors readSseFrames' contract).
        throw new Error(`${this.name} stream ended unexpectedly (no response.completed / [DONE]) — connection reset or truncated upstream`);
      }
    } finally {
      reader.cancel().catch(() => { /* upstream already gone */ });
    }
  }

  /** This provider's OpenAI-style model catalog URL. */
  override get modelsUrl(): string {
    return `${this.baseUrl}/models`;
  }

  /**
   * GET a catalog-style endpoint with this provider's auth header, extra
   * headers, proxy routing, timeout policy and quota bookkeeping. Shared by
   * validateKey (which only reads the status) and custom-endpoint model
   * discovery (#488), which also reads the body — one place owns how we talk
   * to a provider's /models route.
   *
   * Note: transport errors (DNS / timeout / TLS) propagate to the caller.
   * health.ts catches them and marks status='error' WITHOUT incrementing the
   * consecutive-failure counter — only confirmed 401/403 disables a key.
   */
  protected fetchCatalogEndpoint(url: string, apiKey: string, quotaContext?: QuotaObservationContext): Promise<Response> {
    // 30s (not 10s): some upstreams return a large /v1/models catalog that
    // takes >10s from high-latency regions (e.g. NVIDIA NIM measured ~11.2s
    // from India). A 10s cap aborted those calls and health.ts marked a
    // perfectly good key status='error'. 30s aligns with chatCompletion's
    // own slow-upstream allowance and costs nothing for fast providers.
    return this.fetchWithTimeout(url, {
      method: 'GET',
      headers: {
        ...this.authHeader(apiKey),
        ...this.extraHeaders,
      },
      // 'request' bounds: a catalog body that hangs mid-transfer must not
      // stall the health cycle past the deadline.
    }, 30000, { timeoutBounds: 'request' }).then(res => {
      recordQuotaObservationsFromResponse(res, {
        platform: this.platform,
        keyId: quotaContext?.keyId,
        providerAccountId: quotaContext?.providerAccountId,
        quotaPoolKey: quotaContext?.quotaPoolKey,
        endpoint: 'models',
      });
      return res;
    });
  }

  /** The raw `${baseUrl}/models` response, body unread. Used by custom-endpoint
   *  model discovery (#488); unlike validateKey it always hits /models, never a
   *  provider-specific validateUrl, because the caller wants the catalog. */
  fetchModelCatalog(apiKey: string, quotaContext?: QuotaObservationContext): Promise<Response> {
    return this.fetchCatalogEndpoint(this.modelsUrl, apiKey, quotaContext);
  }

  async validateKey(apiKey: string, quotaContext?: QuotaObservationContext): Promise<KeyValidationResult> {
    const res = await this.fetchCatalogEndpoint(this.validateUrl ?? this.modelsUrl, apiKey, quotaContext);
    return this.validationResult(res);
  }
}

/**
 * Some providers (Z.ai glm-4.5-flash, Cloudflare DeepSeek-R1-distill, others)
 * return reasoning models' actual answer in `message.reasoning_content` with
 * `message.content === ""`. Fold reasoning_content into content so OpenAI-
 * compatible clients see a non-empty assistant message.
 *
 * Other providers (Mistral magistral-medium) return `message.content` as an
 * array of text segments instead of a string. Flatten to string.
 */
function normalizeChoices(data: ChatCompletionResponse): void {
  for (const choice of data.choices ?? []) {
    const msg = choice.message as ChatMessage & {
      reasoning_content?: string;
      reasoning?: string;
      content: unknown;
    };
    // Flatten array content (Mistral magistral) → join text segments.
    if (Array.isArray(msg.content)) {
      msg.content = (msg.content as Array<{ text?: string; type?: string }>)
        .map(seg => (typeof seg === 'string' ? seg : (seg.text ?? '')))
        .join('');
    }
    // Inline `<think>…</think>` extraction (DeepSeek-style) BEFORE the fold
    // below: a leading think block moves out of content into
    // reasoning_content. Runs before the fold so a think-only message (no
    // answer after the block) still folds back into content and is never
    // returned as an empty assistant message.
    extractThinkFromMessage(msg);
    // Fold reasoning into content if content is empty AND there are no
    // tool_calls. With tool_calls present, content=null is the correct OpenAI
    // shape; folding reasoning would confuse clients that branch on content.
    // Field naming varies by provider: Z.ai uses `reasoning_content`, Ollama
    // uses `reasoning`. Prefer `reasoning_content` when both are set.
    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    if (!hasToolCalls && (msg.content === '' || msg.content == null)) {
      const fold = (typeof msg.reasoning_content === 'string' && msg.reasoning_content.length > 0)
        ? msg.reasoning_content
        : (typeof msg.reasoning === 'string' && msg.reasoning.length > 0 ? msg.reasoning : null);
      if (fold !== null) msg.content = fold;
    }
  }
}
