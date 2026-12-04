import { describe, it, expect } from 'vitest';
import { dropEmptyOutboundMessages, isEmptyMessageContent, EMPTY_TOOL_RESULT } from '../../lib/empty-content.js';
import { newInBandProviderError, isKeyAuthError } from '../../lib/error-classify.js';
import type { ChatMessage } from '@freellmapi/shared/types.js';

describe('dropEmptyOutboundMessages (che.43)', () => {
  it('returns the same array when nothing is empty', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ];
    expect(dropEmptyOutboundMessages(msgs)).toBe(msgs);
  });

  it('drops empty system/user turns in every spelling', () => {
    const msgs: ChatMessage[] = [
      { role: 'system', content: '' },
      { role: 'user', content: null as unknown as string },
      { role: 'user', content: [] as unknown as string },
      { role: 'user', content: [{ type: 'text', text: '' }] as unknown as string },
      { role: 'user', content: 'real' },
    ];
    const out = dropEmptyOutboundMessages(msgs);
    expect(out).toEqual([{ role: 'user', content: 'real' }]);
  });

  it('keeps a user turn whose array has a non-text part or non-empty text', () => {
    const msgs: ChatMessage[] = [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'x' } }] as unknown as string },
      { role: 'user', content: [{ type: 'text', text: '' }, { type: 'text', text: 'ok' }] as unknown as string },
    ];
    expect(dropEmptyOutboundMessages(msgs)).toBe(msgs);
    expect(isEmptyMessageContent([{ type: 'text', text: ' ' }])).toBe(false);
  });

  it('drops an empty assistant turn without tool_calls, keeps one with tool_calls', () => {
    const msgs: ChatMessage[] = [
      { role: 'assistant', content: '', tool_calls: undefined },
      { role: 'assistant', content: null as unknown as string, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
    ];
    const out = dropEmptyOutboundMessages(msgs);
    expect(out).toHaveLength(1);
    expect(out[0].tool_calls?.[0].id).toBe('c1');
    expect(out[0].content).toBeNull();
  });

  it('fills an empty tool result with the placeholder', () => {
    const out = dropEmptyOutboundMessages([
      { role: 'tool', content: '', tool_call_id: 'c1' },
      { role: 'tool', content: null as unknown as string, tool_call_id: 'c2' },
      { role: 'tool', content: 'kept', tool_call_id: 'c3' },
    ]);
    expect(out.map(m => m.content)).toEqual([EMPTY_TOOL_RESULT, EMPTY_TOOL_RESULT, 'kept']);
  });
});

describe('newInBandProviderError (che.43) — never key-auth for a payload rejection', () => {
  // Shape observed live from radeon via the che-audit relay: the validation
  // error echoes the whole messages array, and the prompt contained '401'.
  const radeon = {
    message: 'Error from provider self-dploy: 400 Bad Request {"error":{"message":"messages: Validation error: '
      + 'message content cannot be empty [{"value": Array [Object {"role": String("system"), "content": String("… see 401 handling …")',
  };

  it('radeon empty-content frame with a stray 401 in the echo is NOT auth', () => {
    const err = newInBandProviderError('DeepSeek-V4.1-Flash (radeon, che-audit)', radeon);
    expect(isKeyAuthError(err)).toBe(false);
    expect(err.status).toBe(400);
    expect(err.message).toContain('in-band provider error from DeepSeek-V4.1-Flash (radeon, che-audit)');
  });

  it('second observed shape (bare validation text, no http prefix) is 400', () => {
    const err = newInBandProviderError('X', { message: 'messages: Validation error: message content cannot be empty [{"value": Array [Object {"role": "system"}]}]' });
    expect(err.status).toBe(400);
    expect(isKeyAuthError(err)).toBe(false);
  });

  it('an explicit numeric status/code on the frame wins', () => {
    expect(newInBandProviderError('X', { message: 'nope', status: 401 }).status).toBe(401);
    expect(newInBandProviderError('X', { message: 'nope', code: '403' }).status).toBe(403);
    expect(isKeyAuthError(newInBandProviderError('X', { message: 'nope', status: 401 }))).toBe(true);
  });

  it('key-specific wording still classifies as auth', () => {
    const err = newInBandProviderError('X', { message: 'API key not valid. Please pass a valid API key.' });
    expect(err.status).toBe(400);
    expect(isKeyAuthError(err)).toBe(true);
  });

  it('a frame that implies nothing keeps the legacy status-less behaviour', () => {
    const err = newInBandProviderError('X', { message: 'tool_use_failed' });
    expect(err.status).toBeUndefined();
    expect(new Error('Groq API error 401: Invalid API Key').message).toContain('401');
    expect(isKeyAuthError(new Error('Groq API error 401: Invalid API Key'))).toBe(true);
  });
});
