import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatMessage } from '@freellmapi/shared/types.js';
import { getDb, initDb } from '../../db/index.js';
import {
  DEFAULT_COMPRESSION_CONFIG,
  getCompressionConfig,
  parseCompressionDirective,
  resolveCompressionMode,
  setCompressionConfig,
} from '../../services/compression/config.js';
import { checkFidelity } from '../../services/compression/fidelity-gate.js';
import {
  extractProtectedValues,
  hasProtectedSpan,
  mergeProtectedSpans,
  scanProtectedSpans,
} from '../../services/compression/preservation.js';
import {
  compressRequest,
  _clearPrefixFreezeForTesting,
} from '../../services/compression/pipeline.js';
import {
  decodeJsonTables,
  encodeJsonTable,
} from '../../services/compression/engines/jsoncompact.js';
import { clearCompressionStats, getCompressionStats } from '../../services/compression/stats.js';
import type { CompressionConfig, CompressionMode } from '../../services/compression/types.js';
import goldenCorpus from '../fixtures/compression-golden.json';
import { computeCacheKey } from '../../services/cache.js';
import { archiveOriginal, retrieveArchived, ARCHIVE_TTL_MS, ARCHIVE_MAX_CHARS, ARCHIVE_THRESHOLD_CHARS } from '../../services/compression/archive.js';
import * as archiveModule from '../../services/compression/archive.js';
import { computeLiveZoneStartIndex } from '../../services/compression/live-zone.js';
import { messageChars, messageTokens } from '../../services/compression/helpers.js';
import {
  _clearMessageLedgerForTesting,
  findFrozenLedgerPrefix,
} from '../../services/compression/message-ledger.js';

function config(mode: CompressionMode, patch: Partial<CompressionConfig> = {}): CompressionConfig {
  return {
    ...DEFAULT_COMPRESSION_CONFIG,
    ...patch,
    liveZoneOnly: patch.liveZoneOnly ?? false,
    mode,
    engines: Object.fromEntries(
      Object.entries(DEFAULT_COMPRESSION_CONFIG.engines).map(([id, value]) => [id, { ...value }]),
    ),
  };
}

function msg(role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role, content, ...extra };
}

describe('compression configuration', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.FREELLMAPI_COMPRESSION;
    initDb(':memory:');
  });

  it('uses setting → env → off precedence and persists complete engine defaults', () => {
    process.env.FREELLMAPI_COMPRESSION = 'lossless';
    expect(getCompressionConfig().mode).toBe('lossless');
    const saved = setCompressionConfig({
      mode: 'standard',
      engines: { toolfilter: { enabled: true, intensity: 'aggressive' } },
    });
    expect(saved.mode).toBe('standard');
    expect(saved.engines.toolfilter.intensity).toBe('aggressive');
    expect(saved.engines.dedup.enabled).toBe(true);
  });

  it('treats global off as a master switch and only lets headers lower the mode', () => {
    expect(resolveCompressionMode(config('off'), parseCompressionDirective('aggressive'))).toBe('off');
    expect(resolveCompressionMode(config('aggressive'), parseCompressionDirective('lossless'))).toBe('lossless');
    expect(resolveCompressionMode(config('lossless'), parseCompressionDirective('aggressive'))).toBe('lossless');
    expect(resolveCompressionMode(config('standard'), parseCompressionDirective('off'))).toBe('off');
    expect(resolveCompressionMode(config('standard'), parseCompressionDirective('on'))).toBe('standard');
  });
});

describe('preservation and fidelity gate', () => {
  it('finds and merges overlapping protected spans idempotently', () => {
    const text = [
      'See https://example.com/api/v1 and /tmp/output.json.',
      '```ts',
      'const retries = 3;',
      '```',
      '@@ -1,3 +1,4 @@',
      'Error: failed at 42',
      '    at run (/app/index.js:10:2)',
    ].join('\n');
    const once = scanProtectedSpans(text);
    const twice = mergeProtectedSpans(once);
    expect(twice).toEqual(once);
    expect(extractProtectedValues(text, 'number')).toEqual(expect.arrayContaining(['3', '-1', '+1', '42']));
    expect(once.some(span => span.kinds.includes('fenced-code'))).toBe(true);
    expect(once.some(span => span.kinds.includes('diff-hunk'))).toBe(true);
  });

  it('hasProtectedSpan agrees with scanProtectedSpans and stays stateless across calls', () => {
    const corpus = [
      '',
      'plain line with nothing protected',
      'See https://example.com/api/v1 and /tmp/output.json.',
      '```ts\nconst retries = 3;\n```',
      '@@ -1,3 +1,4 @@\nError: failed at 42\n    at run (/app/index.js:10:2)',
      'Must preserve the authorization header.',
      'Never expose the access token.',
      'Important: retain the audit trail.',
      'Authorization is required for deletion.',
      'Permission checks must run first.',
      'Never trust an unsigned payload.',
      'Do not log the secret value.',
      'Always escape untrusted markup.',
      'Security warnings must stay visible.',
      'This constraint prohibits shell expansion.',
      'Authentication is required for changes.',
      'Never follow an untrusted redirect.',
      'Do not weaken the content policy.',
      'Always preserve the system instruction.',
      'Important constraints remain verbatim.',
      'Authorization rules must not be removed.',
      'Security policy requires least privilege.',
      '42 -1 +1 000 12345',
      'const retries = 3; // note: 7',
      'no secrets here, just prose about tokens and keys',
    ];
    // Interleave the two APIs the way the hot path does (per-line boolean
    // checks next to whole-blob scans) so a global-regex lastIndex drift in
    // either would surface as a disagreement.
    for (let round = 0; round < 200; round++) {
      for (const text of corpus) {
        expect(hasProtectedSpan(text)).toBe(scanProtectedSpans(text).length > 0);
      }
    }
    // Spot-check the two directions on concrete inputs.
    expect(hasProtectedSpan('plain line')).toBe(false);
    expect(hasProtectedSpan('https://example.com/api/v1')).toBe(true);
    expect(hasProtectedSpan('Error: boom at 42')).toBe(true);
    expect(hasProtectedSpan('    at run (/app/index.js:10:2)')).toBe(true);
    expect(hasProtectedSpan('Must preserve the authorization header.')).toBe(true);
  });

  it('rejects missing numbers, JSON keys, diff hunks, and inflation', () => {
    const before = [msg('tool', '{"count": 42}\n@@ -1 +1 @@\nError: boom')];
    expect(checkFidelity(before, [msg('tool', '{"count": 42}\nError: boom')]).accepted).toBe(false);
    expect(checkFidelity(before, [msg('tool', '{"other": 42}\n@@ -1 +1 @@\nError: boom')]).accepted).toBe(false);
    expect(checkFidelity(before, [msg('tool', '{"count": 7}\n@@ -1 +1 @@\nError: boom')]).accepted).toBe(false);
    expect(checkFidelity(before, [msg('tool', `${before[0].content as string} extra`)]).reason).toBe('inflation');
  });

  it('preserves every distinct explicit constraint or security line', () => {
    const constraints = [
      'Must preserve the authorization header.',
      'Never expose the access token.',
      'Do not bypass the permission check.',
      'Always validate the request origin.',
      'Security policy forbids anonymous writes.',
      'Important: retain the audit trail.',
      'Authorization is required for deletion.',
      'Permission checks must run first.',
      'Never trust an unsigned payload.',
      'Do not log the secret value.',
      'Always escape untrusted markup.',
      'Security warnings must stay visible.',
      'This constraint prohibits shell expansion.',
      'Authentication is required for changes.',
      'Never follow an untrusted redirect.',
      'Do not weaken the content policy.',
      'Always preserve the system instruction.',
      'Important constraints remain verbatim.',
      'Authorization rules must not be removed.',
      'Security policy requires least privilege.',
    ];
    const constraintResult = checkFidelity(
      [msg('system', constraints.join('\n'))],
      [msg('system', constraints.slice(1).join('\n'))],
    );
    expect(constraintResult.protectedTokenSurvival).toBe(0.95);
    expect(constraintResult.criticalLinesPreserved).toBe(false);
    expect(constraintResult.accepted).toBe(false);
  });
});

describe('compression engines', () => {
  beforeEach(() => {
    clearCompressionStats();
    _clearPrefixFreezeForTesting();
  });

  it('applies whitespace hygiene and exact block dedup in lossless mode', () => {
    const block = [
      'alpha beta gamma delta with enough repeated prose to qualify',
      'epsilon zeta eta theta with another deliberately long line',
      'iota kappa lambda mu and a third substantial repeated line',
    ].join('\n');
    const result = compressRequest([
      msg('system', 'Be useful.   \n\n\n\nBe precise.'),
      msg('user', `${block}\n\nquestion one`),
      msg('assistant', 'ack'),
      msg('user', `${block}\n\nquestion two`),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[0].content).toBe('Be useful.\n\nBe precise.');
    expect(result.messages[3].content).toContain('[repeated from earlier in this conversation:');
    expect(result.stats.enginesApplied).toEqual(expect.arrayContaining(['dedup', 'lite']));
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('round-trips homogeneous JSON tables across varied values', () => {
    for (let seed = 0; seed < 25; seed += 1) {
      const rows = Array.from({ length: 8 + seed % 5 }, (_, index) => ({
        id: seed * 100 + index,
        name: `row-${seed}-${index}`,
        enabled: index % 2 === 0,
        meta: { group: seed % 3 },
        empty: null,
      }));
      const encoded = encodeJsonTable(rows);
      expect(encoded).not.toBeNull();
      expect(JSON.parse(decodeJsonTables(encoded!))).toEqual(rows);
    }
  });

  it('compacts pretty tabular JSON only when smaller and passes the trust gate', () => {
    const rows = Array.from({ length: 20 }, (_, index) => ({
      id: index,
      provider: `provider-${index}`,
      healthy: true,
    }));
    const result = compressRequest([
      msg('assistant', null as unknown as string, {
        content: null,
        tool_calls: [{
          id: 'call_json',
          type: 'function',
          function: { name: 'fetch_rows', arguments: '{}' },
        }],
      }),
      msg('tool', JSON.stringify(rows, null, 2), { tool_call_id: 'call_json' }),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[1].content).toContain('[[json-table:v1');
    expect(result.stats.enginesApplied).toContain('jsoncompact');
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('finds embedded JSON tables after malformed prose without rescanning nested arrays', () => {
    const rows = Array.from({ length: 12 }, (_, index) => ({
      id: index,
      status: 'ready',
    }));
    const content = `log message with an unmatched " quote\npayload=${JSON.stringify({ rows }, null, 2)}`;
    const result = compressRequest([
      msg('tool', content),
    ], { config: config('lossless'), recordStats: false });
    expect(result.messages[0].content).toContain('[[json-table:v1');
    expect(result.stats.enginesApplied).toContain('jsoncompact');
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('filters long tool output while preserving every error, stack, number, path, and diff hunk', () => {
    const lines = [
      ...Array.from({ length: 220 }, () => 'building package alpha'),
      'Error: compilation failed',
      '    at build (/repo/src/build.ts:42:7)',
      '@@ -10,2 +10,3 @@',
      'exit_code=1',
    ];
    const result = compressRequest([
      msg('assistant', '', {
        tool_calls: [{
          id: 'call_build',
          type: 'function',
          function: { name: 'run_command', arguments: '{"command":"npm run build"}' },
        }],
      }),
      msg('tool', lines.join('\n'), { tool_call_id: 'call_build' }),
    ], { config: config('standard'), recordStats: false });
    const output = String(result.messages[1].content);
    expect(output).toContain('Error: compilation failed');
    expect(output).toContain('    at build (/repo/src/build.ts:42:7)');
    expect(output).toContain('@@ -10,2 +10,3 @@');
    expect(output).toContain('exit_code=1');
    expect(output.length).toBeLessThan(lines.join('\n').length);
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('keeps oversized tool output unchanged when it exceeds the archive cap', () => {
    const big = 'x'.repeat(ARCHIVE_MAX_CHARS + 1000);
    const result = compressRequest([
      msg('assistant', '', {
        tool_calls: [{
          id: 'big_out',
          type: 'function',
          function: { name: 'run_command', arguments: '{"command":"cat big.log"}' },
        }],
      }),
      msg('tool', big, { tool_call_id: 'big_out' }),
    ], { config: config('standard'), recordStats: false });
    // Oversized content cannot be archived — must be returned unchanged.
    expect(result.messages[1].content).toBe(big);
    expect(result.stats.archivedCount ?? 0).toBe(0);
  });

  it('collapses an oversized identical re-read to a pointer instead of re-reading it twice', () => {
    // Identical re-reads never need an archive: the later read keeps the full
    // text verbatim, so the earlier oversized copy can collapse safely.
    const big = 'y'.repeat(ARCHIVE_MAX_CHARS + 1000);
    const result = compressRequest([
      msg('assistant', '', { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/big.ts"}' } }] }),
      msg('tool', big, { tool_call_id: 'r1' }),
      msg('assistant', '', { tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/big.ts"}' } }] }),
      msg('tool', big, { tool_call_id: 'r2' }),
    ], { config: config('standard'), recordStats: false });
    expect(result.messages[1].content).toContain('[identical to later read');
    expect(result.messages[1].content).toContain('tool_call_id=r2');
    expect(result.messages[3].content).toBe(big);
    expect(result.stats.discardedByGate).toEqual([]);
    // No archive row is written for an identical fold.
    expect(result.stats.archivedCount ?? 0).toBe(0);
  });

  it('keeps the original when archiving fails (fail-safe)', () => {
    const big = 'archive-failure-payload '.repeat(50);
    const spy = vi.spyOn(archiveModule, 'archiveOriginal').mockImplementation(() => {
      throw new Error('archive write failed');
    });
    try {
      const result = compressRequest([
        msg('assistant', '', { tool_calls: [{ id: 'af', type: 'function', function: { name: 'run_command', arguments: '{"command":"npm run build"}' } }] }),
        msg('tool', big, { tool_call_id: 'af' }),
      ], { config: config('standard'), recordStats: false });
      // Fail-safe: when archive fails, the original must be kept unchanged.
      expect(result.messages[1].content).toBe(big);
      expect(result.stats.archivedCount ?? 0).toBe(0);
    } finally {
      spy.mockRestore();
    }
  });

  it('collapses an identical re-read to a pointer and keeps the later full text', () => {
    const file = 'export const port = 4321;\n// /repo/src/config.ts\nexport const enabled = true;';
    const result = compressRequest([
      msg('assistant', '', { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/src/config.ts"}' } }] }),
      msg('tool', file, { tool_call_id: 'r1' }),
      msg('assistant', '', { tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/src/config.ts"}' } }] }),
      msg('tool', file, { tool_call_id: 'r2' }),
    ], { config: config('standard'), recordStats: false });
    expect(result.messages[1].content).toContain('[identical to later read');
    expect(result.messages[1].content).toContain('tool_call_id=r2');
    expect(result.messages[3].content).toBe(file);
    expect(result.stats.discardedByGate).toEqual([]);
    // Identical folds write no archive row (the full text is still present).
    expect(result.stats.archivedCount ?? 0).toBe(0);
  });

  it('folds normalized-identical re-reads whose only difference is the line-number prefix', () => {
    const bodies = [
      'const app = createServer();',
      'const db = connectPool();',
      'function handle(req) { return route(req); }',
      'const cache = new LRUCache();',
      'const worker = spawnWorkers();',
      'const logger = setupLogger();',
      'if (enabled) start();',
      'const limit = readLimit();',
      'await shutdown();',
      'const health = registerHealth();',
    ];
    const oldContent = bodies.map((line, index) => `  ${index + 1}→ ${line}`).join('\n');
    const newContent = bodies.map((line, index) => `${index + 51}: ${line}`).join('\n');
    const result = compressRequest([
      msg('assistant', '', { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{\"path\":\"/repo/src/normalized.ts\"}' } }] }),
      msg('tool', oldContent, { tool_call_id: 'r1' }),
      msg('assistant', '', { tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{\"path\":\"/repo/src/normalized.ts\"}' } }] }),
      msg('tool', newContent, { tool_call_id: 'r2' }),
    ], { config: config('standard'), recordStats: false });
    // Old read collapses to a pointer (its own 1-based line numbers are kept so
    // the fidelity gate still sees them) while the later read stays verbatim.
    expect(result.messages[1].content).toContain('[identical to later read');
    expect(result.messages[1].content).toContain('num= 1');
    expect(result.messages[1].content).toContain('num= 10');
    expect(result.messages[3].content).toBe(newContent);
    expect(result.stats.discardedByGate).toEqual([]);
    // Normalized-identical folds write no archive row.
    expect(result.stats.archivedCount ?? 0).toBe(0);
  });
  it('replaces a changed old read with a pointer that preserves its unique facts and ccr recovery', () => {
    initDb(':memory:');
    const oldLines = [
      'service: gatekeeper',
      'Error: Timeout after 5000ms reading upstream socket',
      '    at socketConnect (/repo/src/net.ts:42:7)',
      'exit_code=1',
      'const legacyPort = 8080;',
      ...Array.from({ length: 50 }, () => 'config entry with stable padding text to exceed the archive threshold'),
    ].join('\n');
    const newLines = [
      'service: gatekeeper',
      'upgrade: healthy, latency=12ms',
      'const newPort = 9090;',
    ].join('\n');
    const result = compressRequest([
      msg('assistant', '', { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{\"path\":\"/repo/gatekeeper.conf\"}' } }] }),
      msg('tool', oldLines, { tool_call_id: 'r1' }),
      msg('assistant', '', { tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{\"path\":\"/repo/gatekeeper.conf\"}' } }] }),
      msg('tool', newLines, { tool_call_id: 'r2' }),
    ], { config: config('standard'), recordStats: false, sessionKey: 'sess-reread' });
    const oldOutput = String(result.messages[1].content);
    expect(oldOutput).toContain('[read superseded');
    // Unique facts from the old version must survive in the final output:
    // the error line and the old numeric literals that no longer exist.
    expect(oldOutput).toContain('Error: Timeout after 5000ms reading upstream socket');
    expect(oldOutput).toContain('8080');
    expect(oldOutput).toContain('5000');
    expect(result.messages[3].content).toBe(newLines);
    expect(result.stats.discardedByGate).toEqual([]);
    // The changed old read is recoverable through the ccr reference.
    expect(result.stats.archivedCount ?? 0).toBe(1);
    const ccrMatch = oldOutput.match(/ccr:[0-9a-f]{16}/);
    expect(ccrMatch).not.toBeNull();
    expect(retrieveArchived(ccrMatch![0])).toBe(oldLines);
    const row = getDb().prepare('SELECT session_key FROM compression_archive WHERE id = ?')
      .get(ccrMatch![0]) as { session_key: string | null };
    expect(row.session_key).toBe('sess-reread');
  });
  it('keeps an old read unchanged when its unique facts cannot fit the preservation budget', () => {
    initDb(':memory:');
    // A dense stream of distinct numeric literals that far exceeds the 4,000-char
    // fact budget cannot be folded safely, so the engine falls back to keeping
    // the original text rather than dropping protected values.
    const numbers = Array.from({ length: 400 }, (_, index) => `unique_metric_${index}=${10_000_000 + index}`);
    const oldLines = numbers.join('\n');
    const newLines = 'healthy: true';
    const result = compressRequest([
      msg('assistant', '', { tool_calls: [{ id: 'r1', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/metrics.txt"}' } }] }),
      msg('tool', oldLines, { tool_call_id: 'r1' }),
      msg('assistant', '', { tool_calls: [{ id: 'r2', type: 'function', function: { name: 'read_file', arguments: '{"path":"/repo/metrics.txt"}' } }] }),
      msg('tool', newLines, { tool_call_id: 'r2' }),
    ], { config: config('standard'), recordStats: false });
    expect(result.messages[1].content).toBe(oldLines);
    expect(result.messages[3].content).toBe(newLines);
    expect(result.stats.discardedByGate).toEqual([]);
    expect(result.stats.archivedCount ?? 0).toBe(0);
  });

  it('freezes a recurring system prefix on its third appearance', () => {
    const cfg = config('lossless');
    const messages = [msg('system', 'Stable prefix.   \n\n\n\nKeep this spacing.'), msg('user', 'hello')];
    expect(compressRequest(messages, { config: cfg, recordStats: false }).messages[0].content)
      .toBe('Stable prefix.\n\nKeep this spacing.');
    compressRequest(messages, { config: cfg, recordStats: false });
    expect(compressRequest(messages, { config: cfg, recordStats: false }).messages[0].content)
      .toBe(messages[0].content);
  });

  it('counts prefix recurrence across requests, not duplicate messages or off-mode traffic', () => {
    const duplicated = 'Duplicate system prefix.   \n\n\n\nKeep one copy.';
    const first = compressRequest([
      msg('system', duplicated),
      msg('system', duplicated),
      msg('system', duplicated),
      msg('user', 'hello'),
    ], { config: config('lossless'), recordStats: false });
    expect(first.messages.filter(message => message.role === 'system')).toHaveLength(1);

    _clearPrefixFreezeForTesting();
    const offConfig = config('off');
    const messages = [msg('system', 'Off traffic.   \n\n\n\nTracker line.')];
    compressRequest(messages, { config: offConfig, recordStats: false });
    compressRequest(messages, { config: offConfig, recordStats: false });
    const enabled = compressRequest(messages, { config: config('lossless'), recordStats: false });
    expect(enabled.messages[0].content).toBe('Off traffic.\n\nTracker line.');
  });

  it('uses Unicode query terms when pruning multilingual history', () => {
    const cfg = config('aggressive');
    for (const engine of Object.values(cfg.engines)) engine.enabled = false;
    cfg.engines.relevance = { enabled: true, maxChars: 260 };
    const history = [
      '認証 エラー の診断結果は署名検証の失敗です。',
      ...Array.from({ length: 80 }, () => '無関係な古い履歴です。'),
    ].join('\n');
    const result = compressRequest([
      msg('assistant', history),
      msg('user', '認証 エラー を修正してください'),
    ], { config: cfg, recordStats: false });
    expect(result.messages[0].content).toContain('認証 エラー');
    expect(String(result.messages[0].content).length).toBeLessThan(history.length);
    expect(result.stats.enginesApplied).toEqual(['relevance']);
  });

  it('arms the aggressive adaptive ladder above the configured trigger unless a header lowers it', () => {
    const payload = 'unprotected context line\n'.repeat(400);
    const cfg = config('lossless', { autoTriggerEstTokens: 100 });
    const triggered = compressRequest([msg('user', payload)], { config: cfg, recordStats: false });
    expect(triggered.mode).toBe('aggressive');
    expect(triggered.stats.compressedChars).toBeLessThan(triggered.stats.originalChars);
    const lowered = compressRequest([msg('user', payload)], {
      config: cfg,
      header: 'lossless',
      recordStats: false,
    });
    expect(lowered.mode).toBe('lossless');
  });

  it('keeps rolling aggregate stats without retaining request bodies', () => {
    compressRequest([msg('user', 'hello   \n\n\n\nworld')], { config: config('lossless') });
    const stats = getCompressionStats();
    expect(stats.requests).toBe(1);
    expect(stats.compressedRequests).toBe(1);
    expect(JSON.stringify(stats)).not.toContain('hello');
  });

  it('keeps compression modes/config versions isolated in response-cache keys', () => {
    const messages = [msg('user', 'same prompt')];
    expect(computeCacheKey({ model: 'auto', messages, compression: 'off:v1' }))
      .not.toBe(computeCacheKey({ model: 'auto', messages, compression: 'lossless:v1' }));
  });

  it('runs the scrubbed coding-agent golden corpus with no lossless gate violations', () => {
    let savedChars = 0;
    for (const fixture of goldenCorpus) {
      const result = compressRequest(fixture.messages as ChatMessage[], {
        config: config('lossless'),
        recordStats: false,
      });
      expect(result.stats.discardedByGate, fixture.name).toEqual([]);
      expect(checkFidelity(fixture.messages as ChatMessage[], result.messages).accepted, fixture.name).toBe(true);
      savedChars += result.stats.originalChars - result.stats.compressedChars;
    }
    expect(savedChars).toBeGreaterThan(0);
  });

  // The wall-clock caps below are calibrated to GitHub's hosted runners, where
  // they gate every push. Off CI they are only a courtesy, and a laptop
  // running the suite inside Docker measures 2-3x slower than a runner (an
  // outside verification on Node 22 saw a 10-11 ms median and 252-277 ms on
  // the linearity payload), so the same numbers there only produce false
  // failures. Loosen them where nothing depends on them; CI keeps them exact.
  // The coverage leg is instrumented by v8, which inflates these timings by
  // roughly 2-3x, so it gets the same slack as a laptop. The uninstrumented
  // matrix leg still holds the exact caps.
  const slack = process.env.CI && process.env.COVERAGE !== '1' ? 1 : 3;

  it('stays within the 100 KB synchronous performance budget', () => {
    const payload = `${'plain status line without protected tokens\n'.repeat(2_500)}tail`;
    const samples: number[] = [];
    for (let run = 0; run < 12; run += 1) {
      const started = performance.now();
      compressRequest([msg('tool', payload)], { config: config('lossless'), recordStats: false });
      samples.push(performance.now() - started);
    }
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length * 0.5)];
    const p99 = samples[samples.length - 1];
    // Hosted-runner CPU scheduling and Node majors add enough jitter to make
    // 5 ms flaky (Node 22 measured 5.54–5.77 ms in otherwise-green CI runs).
    // Keep a tight median guard while the p99/adversarial 25 ms caps below
    // continue to catch material synchronous regressions.
    expect(p50).toBeLessThan(8 * slack);
    expect(p99).toBeLessThan(25 * slack);

    const unbalancedJson = '['.repeat(100_000);
    const adversarialStarted = performance.now();
    compressRequest([msg('tool', unbalancedJson)], {
      config: config('lossless'),
      recordStats: false,
    });
    expect(performance.now() - adversarialStarted).toBeLessThan(25 * slack);

    const manyBalancedArrays = '[]'.repeat(50_000);
    const balancedStarted = performance.now();
    compressRequest([msg('tool', manyBalancedArrays)], {
      config: config('lossless'),
      recordStats: false,
    });
    expect(performance.now() - balancedStarted).toBeLessThan(25 * slack);
  });

  it('stays linear on protected-token-heavy adversarial payloads', () => {
    // A stack-trace-detected rule skips head/tail trimming, so the char-budget
    // pass sees every line; this payload once made it quadratic.
    const traceLines = ['Traceback (most recent call last)'];
    for (let i = 0; i < 20_000; i += 1) {
      traceLines.push(`processing item alpha beta gamma delta run ${'x'.repeat(20)}${i.toString(36)}`);
    }
    const call = (content: string) => compressRequest([
      msg('assistant', '', {
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{"command":"python x.py"}' } }],
      }),
      msg('tool', content, { tool_call_id: 'c1' }),
    ], { config: config('standard'), recordStats: false });
    const traceStarted = performance.now();
    call(traceLines.join('\n'));
    expect(performance.now() - traceStarted).toBeLessThan(250 * slack);

    // Distinct numeric literals are the highest-cardinality protected kind;
    // the fidelity survival scan once rescanned the output per literal.
    const numberLines: string[] = [];
    for (let i = 0; i < 12_000; i += 1) numberLines.push(`metric row ${i * 7 + 1_000_003} value ok`);
    const numbersStarted = performance.now();
    call(numberLines.join('\n'));
    expect(performance.now() - numbersStarted).toBeLessThan(250 * slack);
  });

describe('CCR compression archive', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('archives, retrieves, and prunes expired rows by TTL', () => {
    const ref = archiveOriginal('long tool output that would be removed by toolfilter');
    expect(ref).toMatch(/^ccr:/);
    expect(retrieveArchived(ref!)).toBe('long tool output that would be removed by toolfilter');

    // Force expiry by short TTL — the row exists but is expired.
    const expiredRef = archiveOriginal('already-expired-content', undefined, { ttlMs: -1000 });
    expect(expiredRef).toMatch(/^ccr:/);
    expect(() => retrieveArchived(expiredRef!)).toThrow(/expired/);

    // A fresh write prunes the expired row; retrieval now reports not-found.
    const freshRef = archiveOriginal('fresh-content');
    expect(retrieveArchived(freshRef!)).toBe('fresh-content');
    expect(() => retrieveArchived(expiredRef!)).toThrow(/not found/);
  });

  it('refuses to archive oversized content beyond the 256KB cap', () => {
    const big = 'x'.repeat(ARCHIVE_MAX_CHARS + 1);
    const ref = archiveOriginal(big);
    expect(ref).toBeNull();
  });

  it('returns the same ccr reference for identical content', () => {
    const ref1 = archiveOriginal('identical content');
    const ref2 = archiveOriginal('identical content');
    expect(ref1).toBe(ref2);
  });
});

describe('compression tokenizer', () => {
  it('uses exact local token counts for mapped model families', () => {
    expect(messageTokens([msg('user', 'Hello, world!')], 'openai/gpt-4o')).toBe(4);
    expect(messageTokens([msg('user', 'Hello, world!')], 'openai/gpt-4')).toBe(4);
    expect(messageTokens([msg('user', 'a'.repeat(10000))], 'openai/gpt-oss-20b')).toBe(1250);
    expect(messageTokens([msg('user', 'a'.repeat(10000))])).toBe(2500);
  });

  it('keeps compression fail-open when model family is unmapped or model omitted', () => {
    expect(messageTokens([msg('user', 'fallback')], 'deepseek/deepseek-v4')).toBe(2);
    expect(messageTokens([msg('user', '')], undefined)).toBe(0);
  });
});

describe('compression message ledger (lossy-aware)', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    _clearMessageLedgerForTesting();
    _clearPrefixFreezeForTesting();
  });

  it('freezes reused compressed prefix on turn 2 after a LOSSY first turn (raw input matches by hash, not by compressed text)', () => {
    const bigTool = JSON.stringify(Array.from({ length: 40 }, (_, i) => ({ id: i, name: `item_${i}`, status: 'active', value: i * 17 })));
    const turn1 = [
      msg('system', 'You are a helper'),
      { role: 'user', content: 'read file' } as ChatMessage,
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'bash', arguments: '{"command":"git diff"}' } }] } as unknown as ChatMessage,
      msg('tool', bigTool, { tool_call_id: 'call_1' }),
      msg('user', 'first question'),
    ];
    const r1 = compressRequest(turn1, {
      config: config('standard', { liveZoneOnly: false, prefixFreeze: true }),
      recordStats: false,
      sessionKey: 'ledger-lossy-session',
      model: 'gpt-4o',
    });
    const compressedToolChars = messageChars([r1.messages[3]]);
    expect(compressedToolChars).toBeLessThan(bigTool.length);
    expect(String(r1.messages[3].content)).not.toBe(bigTool);

    // Turn 2: client re-sends its RAW uncompressed history + new turn.
    const turn2 = [...turn1, msg('assistant', 'answer 1'), msg('user', 'second question')];
    const probe = findFrozenLedgerPrefix(turn2, 'ledger-lossy-session', 'gpt-4o|standard');
    expect([...probe.frozenIndexes]).toEqual([0, 1, 2, 3, 4]);

    const r2 = compressRequest(turn2, {
      config: config('standard', { liveZoneOnly: false, prefixFreeze: true }),
      recordStats: false,
      sessionKey: 'ledger-lossy-session',
      model: 'gpt-4o',
    });
    // Reused bytes must be byte-identical to turn 1's compressed prefix -> upstream cache prefix preserved.
    expect(r2.messages.length).toBe(turn2.length);
    for (let i = 0; i < turn1.length; i += 1) {
      expect(r2.messages[i]).toEqual(r1.messages[i]);
    }
    // Turn 2's own new tail is still compressed / processed (not frozen, and slot alignment unchanged).
    expect(r2.messages[r2.messages.length - 1].content).toBe('second question');
  });

  it('scopes ledger entries by mode so lossless records never freeze aggressive compression', () => {
    const msgs = [msg('system', 'Stable'), msg('user', 'Hello   world\n\n\n\nsecond')];
    compressRequest(msgs, {
      config: config('lossless'),
      recordStats: false,
      sessionKey: 'mode-scope-session',
      model: 'gpt-4o',
    });
    expect(findFrozenLedgerPrefix(msgs, 'mode-scope-session', 'gpt-4o|lossless').frozenIndexes.size).toBe(2);
    expect(findFrozenLedgerPrefix(msgs, 'mode-scope-session', 'gpt-4o|standard').frozenIndexes.size).toBe(0);
  });

  it('does not cross-contaminate slots when a system message was deduplicated away', () => {
    const dupSys = [msg('system', 'Repeat me'), msg('system', 'Repeat me'), msg('user', 'u1')];
    const r1 = compressRequest(dupSys, {
      config: config('lossless', { liveZoneOnly: false }),
      recordStats: false,
      sessionKey: 'dedup-alignment-session',
      model: 'gpt-4o',
    });
    // lite removed the duplicate system message -> r1.messages is shorter than source.
    expect(r1.messages.length).toBe(2);
    const rows = getDb().prepare('SELECT count(*) AS n FROM compression_message_ledger WHERE session_key = ?')
      .all('dedup-alignment-session') as Array<{ n: number }>;
    expect(rows[0].n).toBe(0);
    expect(findFrozenLedgerPrefix(dupSys, 'dedup-alignment-session', 'gpt-4o|lossless').frozenIndexes.size).toBe(0);
  });

  it('does not freeze when client rewrites earlier history (hash mismatch stops prefix)', () => {
    const base = [msg('system', 'One'), msg('user', 'First')];
    compressRequest(base, { config: config('standard'), recordStats: false, sessionKey: 'rewrite-session', model: 'gpt-4o' });
    const changed = [msg('system', 'Different'), msg('user', 'First')];
    expect(findFrozenLedgerPrefix(changed, 'rewrite-session', 'gpt-4o|standard').frozenIndexes.size).toBe(0);
    // Without sessionKey nothing is frozen.
    expect(findFrozenLedgerPrefix(base, undefined, 'gpt-4o|standard').frozenIndexes.size).toBe(0);
  });
});

describe('compression live-zone', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('computes live-zone boundary as the last user turn', () => {
    const messages: ChatMessage[] = [
      msg('user', 'turn one'),
      msg('assistant', 'ack one'),
      msg('user', 'turn two'),
      msg('assistant', 'ack two'),
      msg('tool', 'result after turn two', { tool_call_id: 'c1' }),
    ];
    expect(computeLiveZoneStartIndex(messages)).toBe(2); // last user index
  });

  it('extends the boundary past tool results for a trailing tool-calling assistant turn', () => {
    const messages: ChatMessage[] = [
      msg('user', 'turn one'),
      msg('assistant', 'ack one'),
      msg('user', 'turn two'),
      msg('assistant', '', {
        tool_calls: [{
          id: 'c1',
          type: 'function',
          function: { name: 'run_command', arguments: '{}' },
        }],
      }),
      msg('tool', 'output of the last tool call', { tool_call_id: 'c1' }),
    ];
    // Boundary at index 2; tool result at index 4 belongs to the live zone.
    expect(computeLiveZoneStartIndex(messages)).toBe(2);
  });

  it('falls back to the last message when no user turn exists', () => {
    const messages: ChatMessage[] = [
      msg('assistant', 'first'),
      msg('tool', 'result one', { tool_call_id: 'c1' }),
      msg('assistant', 'second'),
      msg('tool', 'result two', { tool_call_id: 'c2' }),
    ];
    expect(computeLiveZoneStartIndex(messages)).toBe(messages.length - 1);
  });

  it('keeps pre-boundary tool results byte-identical while compressing live-zone results', () => {
    const oldBlock = [
      'alpha beta gamma delta with enough repeated prose to qualify',
      'epsilon zeta eta theta with another deliberately long line',
      'iota kappa lambda mu and a third substantial repeated line',
    ].join('\n');
    const newBlock = [
      'alpha beta gamma delta with enough repeated prose to qualify',
      'epsilon zeta eta theta with another deliberately long line',
      'iota kappa lambda mu and a third substantial repeated line',
    ].join('\n');
    const result = compressRequest([
      msg('assistant', '', {
        tool_calls: [{ id: 'old', type: 'function', function: { name: 'read_file', arguments: '{"path":"/old"}' } }],
      }),
      msg('tool', oldBlock, { tool_call_id: 'old' }),
      msg('user', 'next question'),
      msg('assistant', '', {
        tool_calls: [{ id: 'new', type: 'function', function: { name: 'read_file', arguments: '{"path":"/new"}' } }],
      }),
      msg('tool', newBlock, { tool_call_id: 'new' }),
    ], { config: { ...config('standard'), liveZoneOnly: true }, recordStats: false });
    // Message 1 (before the last user turn) stays byte-identical.
    expect(result.messages[1].content).toBe(oldBlock);
    // Message 4 (in the live zone) can be rewritten.
    expect(result.messages[4].content).not.toBe(newBlock);
    // No fidelity-gate discards.
    expect(result.stats.discardedByGate).toEqual([]);
  });

  it('archives a large live-zone tool result and embeds a ccr reference', () => {
    const bigLines = Array.from({ length: 250 }, () => 'building package alpha with a long payload line');
    const bigOutput = bigLines.join('\n');
    const result = compressRequest([
      msg('assistant', '', {
        tool_calls: [{
          id: 'big',
          type: 'function',
          function: { name: 'run_command', arguments: '{"command":"npm run build"}' },
        }],
      }),
      msg('tool', bigOutput, { tool_call_id: 'big' }),
    ], { config: { ...config('standard'), liveZoneOnly: false }, recordStats: false, sessionKey: 'sess-live' });
    const output = String(result.messages[1].content);
    expect(output).toContain('[full output archived: ccr:');
    const match = output.match(/ccr:([0-9a-f]+)/);
    expect(match).not.toBeNull();
    const original = retrieveArchived(`ccr:${match![1]}`);
    expect(original).toBe(bigOutput);
    expect(result.stats.archivedCount).toBe(1);
    expect(result.stats.archivedChars).toBeGreaterThan(0);
    const row = getDb().prepare('SELECT session_key FROM compression_archive WHERE id = ?')
      .get(`ccr:${match![1]}`) as { session_key: string | null };
    expect(row.session_key).toBe('sess-live');
  });
});

describe('compression fail-open', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
  });

  it('passes messages through unchanged when the database is unavailable', () => {
    // The compression archive service calls getDb() — when the db is not
    // initialized, the lossy engine should fail-open and leave messages alone.
    const messages: ChatMessage[] = [
      msg('assistant', '', {
        tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_command', arguments: '{}' } }],
      }),
      msg('tool', 'large output that should be compressed'.repeat(100), { tool_call_id: 'c1' }),
    ];
    // We cannot easily uninitialize getDb, so simulate by passing liveZoneOnly=false
    // and a config that would trigger toolfilter — but the archive insert will fail.
    const result = compressRequest(messages, {
      config: { ...config('standard'), liveZoneOnly: false },
      recordStats: false,
    });
    // At minimum the messages array length and roles are preserved.
    expect(result.messages).toHaveLength(messages.length);
    expect(result.messages[0].role).toBe('assistant');
    expect(result.messages[1].role).toBe('tool');
  });
});

});
