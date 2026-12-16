import { describe, it, expect } from 'vitest';
import {
  describeErrorCause,
  formatErrorWithCause,
} from '../../lib/error-classify.js';

function coded(code: string, message: string): Error {
  const err = new Error(message);
  (err as Error & { code?: string }).code = code;
  return err;
}

// The Node 20 undici shape this targets: a generic `fetch failed` wrapper whose
// real failure (a socket error, sometimes nested) lives in `.cause`.
function fetchWrapped(inner: unknown): Error {
  return new Error('fetch failed', { cause: inner });
}

describe('describeErrorCause', () => {
  it('surfaces an undici socket code + message from err.cause', () => {
    const err = fetchWrapped(coded('ECONNRESET', 'read ECONNRESET'));
    expect(describeErrorCause(err)).toBe('read ECONNRESET');
  });

  it('includes the code when the message does not already spell it', () => {
    const err = fetchWrapped(coded('UND_ERR_BODY_TIMEOUT', 'body timeout'));
    expect(describeErrorCause(err)).toBe('UND_ERR_BODY_TIMEOUT: body timeout');
  });

  it('walks one nested level (cause.cause)', () => {
    const inner = coded('UND_ERR_SOCKET', 'other side closed');
    const wrapper = fetchWrapped(new Error('Provider request failed', { cause: inner }));
    expect(describeErrorCause(wrapper)).toBe('Provider request failed ← UND_ERR_SOCKET: other side closed');
  });

  it('joins the cause and its nested cause.cause when both are distinct', () => {
    const leaf = coded('ECONNRESET', 'read ECONNRESET');
    const cause = new Error('socket closed', { cause: leaf });
    const err = fetchWrapped(cause);
    expect(describeErrorCause(err)).toBe('socket closed ← read ECONNRESET');
  });

  it('returns null when there is no cause', () => {
    expect(describeErrorCause(new Error('plain failure'))).toBeNull();
    expect(describeErrorCause(null)).toBeNull();
    expect(describeErrorCause(undefined)).toBeNull();
    expect(describeErrorCause(new Error('nope', { cause: 'not-an-object' }))).toBeNull();
  });

  it('does not hang on a self-referential cause chain', () => {
    const err: any = new Error('Provider request failed');
    err.cause = err;
    expect(describeErrorCause(err)).toBeNull();
  });

  it('does not repeat an identical message across two links', () => {
    const cause = new Error('read ECONNRESET');
    const err = fetchWrapped(new Error('read ECONNRESET', { cause }));
    expect(describeErrorCause(err)).toBe('read ECONNRESET');
  });
});

describe('formatErrorWithCause', () => {
  it('appends the cause suffix to a generic wrapper message', () => {
    const err = fetchWrapped(coded('ECONNRESET', 'read ECONNRESET'));
    expect(formatErrorWithCause(err)).toBe('fetch failed (cause=read ECONNRESET)');
  });

  it('surfaces an undici body-timeout code the top-level message hides', () => {
    const err = fetchWrapped(coded('UND_ERR_BODY_TIMEOUT', 'body timeout'));
    expect(formatErrorWithCause(err)).toBe('fetch failed (cause=UND_ERR_BODY_TIMEOUT: body timeout)');
  });

  it('leaves the message unchanged when there is no cause', () => {
    expect(formatErrorWithCause(new Error('plain failure'))).toBe('plain failure');
  });

  it('leaves the message unchanged when it already carries the cause text', () => {
    const err = new Error('read ECONNRESET', { cause: coded('ECONNRESET', 'read ECONNRESET') });
    expect(formatErrorWithCause(err)).toBe('read ECONNRESET');
  });
});
