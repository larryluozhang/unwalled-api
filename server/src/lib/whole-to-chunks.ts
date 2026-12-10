// Replay a single non-streamed ChatCompletionResponse as the SSE chunk stream
// a streaming client expected (che.48). Used by the whole-request stream mode
// for relay upstreams whose streaming endpoint never delivers content chunks.
import type { ChatCompletionChunk, ChatCompletionResponse, ChatToolCall } from '@freellmapi/shared/types.js';

/**
 * Turn one whole ChatCompletionResponse into the sequence of
 * ChatCompletionChunk frames an OpenAI streaming client can consume.
 *
 * Order follows OpenAI's streaming semantics and matches what the downstream
 * inbound-chat / responses / proxy handlers already understand:
 *  1. an assistant role frame,
 *  2. reasoning_content, if present,
 *  3. the content, if present,
 *  4. each tool_call as its own delta (with ascending index),
 *  5. a terminal frame carrying choices[0].finish_reason,
 *  6. a trailing usage frame when the response carries usage.
 */
export function* wholeToChunks(data: ChatCompletionResponse, modelId: string): Generator<ChatCompletionChunk> {
  const choice = data.choices?.[0];
  const id = data.id;
  const created = data.created;
  const base = { id, object: 'chat.completion.chunk' as const, created, model: modelId };

  // 1. role frame — the client learns the turn is assistant before any content.
  yield { ...base, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] };

  // 2. reasoning content first, so thinking appears before the answer.
  const reasoning = choice?.message?.reasoning_content;
  if (reasoning) {
    yield { ...base, choices: [{ index: 0, delta: { reasoning_content: reasoning }, finish_reason: null }] };
  }

  // 3. content.
  const content = choice?.message?.content;
  if (typeof content === 'string' && content.length > 0) {
    yield { ...base, choices: [{ index: 0, delta: { content }, finish_reason: null }] };
  }

  // 4. each tool call as its own delta, with ascending index.
  const toolCalls = choice?.message?.tool_calls;
  if (Array.isArray(toolCalls)) {
    for (let i = 0; i < toolCalls.length; i++) {
      const call = toolCalls[i];
      const tc = { id: call.id, type: call.type, function: call.function } as ChatToolCall;
      if (call.thought_signature !== undefined) tc.thought_signature = call.thought_signature;
      yield {
        ...base,
        choices: [{ index: 0, delta: { tool_calls: [{ index: i, ...tc } as unknown as ChatToolCall] }, finish_reason: null }],
      };
    }
  }

  // 5. terminal frame: carries the finish reason. If the response omitted it,
  //    default to 'stop'.
  const finishReason = choice?.finish_reason ?? 'stop';
  yield { ...base, choices: [{ index: 0, delta: {}, finish_reason: finishReason }] };

  // 6. usage frame, matching stream_options.include_usage shape (choices []).
  if (data.usage) {
    yield { ...base, choices: [], usage: data.usage };
  }
}
