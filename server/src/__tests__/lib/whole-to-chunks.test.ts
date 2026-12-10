import { describe, expect, it } from 'vitest';
import type { ChatCompletionResponse } from '@freellmapi/shared/types.js';
import { wholeToChunks } from '../../lib/whole-to-chunks.js';

const base = (overrides: Partial<ChatCompletionResponse> = {}): ChatCompletionResponse => ({
  id: 'chatcmpl-test-1',
  object: 'chat.completion',
  created: 1700000000,
  model: 'gemini-4-neon',
  choices: [{
    index: 0,
    message: { role: 'assistant', content: null as unknown as string },
    finish_reason: 'stop',
  }],
  usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
  ...overrides,
});

describe('wholeToChunks', () => {
  it('emits role, content, terminal finish_reason, then usage for a plain answer', () => {
    const data = base({
      choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }],
    });
    const chunks = [...wholeToChunks(data, 'gemini-4-neon')];
    // every frame except the trailing usage frame carries a choices[0].delta
    const deltas = chunks.filter(c => c.choices.length > 0).map(c => c.choices[0].delta);
    expect(deltas).toEqual([
      { role: 'assistant' },
      { content: 'hi there' },
      {},
    ]);
    expect(chunks[0].choices[0].finish_reason).toBeNull();
    // terminal frame carries the finish_reason
    expect(chunks[2].choices[0].finish_reason).toBe('stop');
    expect(chunks[chunks.length - 1].choices).toEqual([]);
    expect(chunks[chunks.length - 1].usage).toEqual(data.usage);
    expect(chunks[0].model).toBe('gemini-4-neon');
    expect(chunks[0].id).toBe('chatcmpl-test-1');
  });

  it('omits the usage frame when the response has no usage', () => {
    const data = base({
      usage: undefined as any,
      choices: [{ index: 0, message: { role: 'assistant', content: 'x' }, finish_reason: 'stop' }],
    });
    const chunks = [...wholeToChunks(data, 'gemini-4-neon')];
    expect(chunks).toHaveLength(3);
    expect(chunks[chunks.length - 1].choices[0].finish_reason).toBe('stop');
  });

  it('replays pure tool_calls with ascending index', () => {
    const data = base({
      usage: undefined as any,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null as unknown as string,
          tool_calls: [
            { id: 'call-a', type: 'function', function: { name: 'a', arguments: '{}' } },
            { id: 'call-b', type: 'function', function: { name: 'b', arguments: '{}' } },
          ],
        },
        finish_reason: 'tool_calls',
      }],
    });
    const chunks = [...wholeToChunks(data, 'gemini-4-neon')];
    // role, then two tool_call deltas, then terminal
    expect(chunks).toHaveLength(4);
    expect(chunks[1].choices[0].delta.tool_calls).toEqual([{ index: 0, id: 'call-a', type: 'function', function: { name: 'a', arguments: '{}' } }]);
    expect(chunks[2].choices[0].delta.tool_calls).toEqual([{ index: 1, id: 'call-b', type: 'function', function: { name: 'b', arguments: '{}' } }]);
    expect(chunks[3].choices[0].delta).toEqual({});
    expect(chunks[3].choices[0].finish_reason).toBe('tool_calls');
  });

  it('orders reasoning, then content, then tool_calls', () => {
    const data = base({
      usage: undefined as any,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: 'the answer',
          reasoning_content: 'thinking...',
          tool_calls: [{ id: 'call-1', type: 'function', function: { name: 't', arguments: '{}' } }],
        },
        finish_reason: 'tool_calls',
      }],
    });
    const chunks = [...wholeToChunks(data, 'gemini-4-neon')];
    expect(chunks.map(c => c.choices?.[0]?.delta)).toEqual([
      { role: 'assistant' },
      { reasoning_content: 'thinking...' },
      { content: 'the answer' },
      { tool_calls: [{ index: 0, id: 'call-1', type: 'function', function: { name: 't', arguments: '{}' } }] },
      {},
    ]);
    expect(chunks[4].choices[0].finish_reason).toBe('tool_calls');
  });

  it('passes a non-default finish_reason through', () => {
    const data = base({
      choices: [{ index: 0, message: { role: 'assistant', content: 'long' }, finish_reason: 'length' }],
    });
    const chunks = [...wholeToChunks(data, 'gemini-4-neon')];
    const terminal = chunks.find(c => c.choices[0].delta && Object.keys(c.choices[0].delta).length === 0);
    expect(terminal).toBeDefined();
    expect(terminal!.choices[0].finish_reason).toBe('length');
  });
});
