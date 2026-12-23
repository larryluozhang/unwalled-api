import { describe, expect, it } from 'vitest';
import type { Request } from 'express';
import { resolveCompressionSessionKey } from '../../lib/session-key.js';

function fakeReq(headers: Record<string, string | string[] | undefined> = {}): Request {
  const lower: Record<string, string | string[] | undefined> = {};
  for (const [k, v] of Object.entries(headers)) lower[k.toLowerCase()] = v;
  return { headers: lower } as unknown as Request;
}

describe('resolveCompressionSessionKey', () => {
  it('reads x-session-id first', () => {
    expect(resolveCompressionSessionKey(fakeReq({ 'x-session-id': ' hdr-1 ' }), { prompt_cache_key: 'body-1' })).toBe('hdr-1');
  });

  it('accepts x-claude-code-session-id (Claude Code) and x-codex-session-id / session-id (Codex)', () => {
    expect(resolveCompressionSessionKey(fakeReq({ 'x-claude-code-session-id': 'claude-sess-1' }), {})).toBe('claude-sess-1');
    expect(resolveCompressionSessionKey(fakeReq({ 'x-codex-session-id': 'codex-sess-1' }), {})).toBe('codex-sess-1');
    expect(resolveCompressionSessionKey(fakeReq({ 'session-id': 'plain-sess-1' }), {})).toBe('plain-sess-1');
  });

  it('handles array-valued headers (repeated header lines)', () => {
    expect(resolveCompressionSessionKey(fakeReq({ 'x-codex-session-id': ['arr-sess', 'ignored'] }), {})).toBe('arr-sess');
  });

  it('falls back to prompt_cache_key when no session header is sent (Kimi Code behavior)', () => {
    expect(resolveCompressionSessionKey(fakeReq(), { prompt_cache_key: 'kimi-uuid-1234' })).toBe('kimi-uuid-1234');
  });

  it('uses session_id from metadata.user_id only when explicitly present in a JSON field', () => {
    const body = { metadata: { user_id: JSON.stringify({ user_hash: 'abc', session_id: 'sess-from-meta-99' }) } };
    expect(resolveCompressionSessionKey(fakeReq(), body)).toBe('sess-from-meta-99');
  });

  it('never treats a bare user_id hash as a session key', () => {
    expect(resolveCompressionSessionKey(fakeReq(), { metadata: { user_id: 'user_hash_only_12345' } })).toBeUndefined();
  });

  it('prefers explicit header over prompt_cache_key and ignores empty strings', () => {
    expect(resolveCompressionSessionKey(fakeReq({ 'x-session-id': '   ' }), { prompt_cache_key: 'pk-valid' })).toBe('pk-valid');
    expect(resolveCompressionSessionKey(fakeReq({ 'x-claude-code-session-id': 'cc-1' }), { prompt_cache_key: 'pk-2' })).toBe('cc-1');
  });
});
