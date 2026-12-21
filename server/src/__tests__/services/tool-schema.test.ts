import { beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage, ChatToolDefinition } from '@freellmapi/shared/types.js';
import { getDb, initDb } from '../../db/index.js';
import {
  DEFAULT_COMPRESSION_CONFIG,
} from '../../services/compression/config.js';
import { compressRequest, droppedToolCalled } from '../../services/compression/pipeline.js';
import {
  applyToolSchemaFilter,
  TOOL_SCHEMA_MIN_TOOLS,
} from '../../services/compression/engines/toolschema.js';
import type { CompressionConfig } from '../../services/compression/types.js';

function cfg(): CompressionConfig {
  return {
    ...DEFAULT_COMPRESSION_CONFIG,
    liveZoneOnly: false,
    mode: 'aggressive',
    engines: Object.fromEntries(
      Object.entries(DEFAULT_COMPRESSION_CONFIG.engines).map(([id, value]) => [
        id,
        id === 'toolschema'
          ? { ...value, enabled: true, minChars: 100, maxTools: 12 }
          : { ...value },
      ]),
    ),
  };
}

function tool(name: string, description: string): ChatToolDefinition {
  return {
    type: 'function',
    function: {
      name,
      description,
      parameters: { type: 'object', properties: {} },
    },
  };
}

function msg(role: ChatMessage['role'], content: string, extra: Partial<ChatMessage> = {}): ChatMessage {
  return { role, content, ...extra };
}

const MANY_TOOLS: ChatToolDefinition[] = [
  'read_file', 'write_file', 'list_directory', 'search_code', 'run_command',
  'git_status', 'git_diff', 'create_task', 'update_task', 'delete_task',
  'deploy_service', 'rollback_deployment', 'query_database', 'send_email',
  'search_web', 'fetch_url', 'parse_json', 'format_code', 'lint_project',
  'run_tests', 'create_ticket', 'close_ticket', 'notify_user', 'set_reminder',
  'open_browser', 'take_screenshot', 'click_element', 'type_text', 'scroll_page',
  'connect_ssh', 'disconnect_ssh', 'run_sql', 'create_branch', 'merge_pull_request',
].map((name, index) => tool(name, `Tool ${index}: ${name.replace(/_/g, ' ')} utility for the agent`));

describe('tool-schema filtering', () => {
  beforeEach(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    delete process.env.FREELLMAPI_COMPRESSION;
    initDb(':memory:');
  });

  it('is disabled by default', () => {
    const tools = MANY_TOOLS.slice(0, 20);
    const cfgDisabled = cfg();
    (cfgDisabled.engines.toolschema as Record<string, unknown>).enabled = false;
    const result = compressRequest([msg('user', 'help me read a file')], {
      config: cfgDisabled,
      tools,
      recordStats: false,
    });
    // Filter is off → tools undefined → caller forwards original list.
    expect(result.tools).toBeUndefined();
    expect(result.stats.toolSchema).toBeDefined();
    expect(result.stats.toolSchema!.applied).toBe(false);
  });

  it('drops irrelevant tool definitions and keeps relevant ones', () => {
    const tools = MANY_TOOLS.slice();
    const query = 'please read the file src/index.ts and run the tests';
    const result = compressRequest([msg('user', query)], {
      config: cfg(),
      tools,
      recordStats: false,
    });
    const stats = result.stats.toolSchema;
    expect(stats).toBeDefined();
    expect(stats!.applied).toBe(true);
    expect(stats!.keptCount).toBeLessThan(stats!.originalCount);
    expect(stats!.dropped.length).toBeGreaterThan(0);
    // Relevant tools are kept.
    const keptNames = new Set((result.tools ?? []).map(t => t.function.name));
    expect(keptNames.has('read_file')).toBe(true);
    expect(keptNames.has('run_tests')).toBe(true);
    // Irrelevant tools are dropped.
    expect(keptNames.has('send_email')).toBe(false);
    expect(keptNames.has('take_screenshot')).toBe(false);
  });

  it('always keeps a tool the model already called this turn', () => {
    const tools = MANY_TOOLS.slice();
    const query = 'run the deploy';
    const messages: ChatMessage[] = [
      msg('user', query),
      {
        role: 'assistant',
        content: null,
        tool_calls: [{ id: 't1', type: 'function', function: { name: 'deploy_service', arguments: '{}' } }],
      },
      msg('user', 'continue'),
    ];
    const result = compressRequest(messages, { config: cfg(), tools, recordStats: false });
    const keptNames = new Set((result.tools ?? []).map(t => t.function.name));
    // Pinned by a call in the retained window; must survive even a small maxTools.
    expect(keptNames.has('deploy_service')).toBe(true);
  });

  it('is a no-op below the tool-count threshold', () => {
    const tools = MANY_TOOLS.slice(0, 8);
    const result = compressRequest([msg('user', 'read a file and run tests')], {
      config: cfg(),
      tools,
      recordStats: false,
    });
    expect(result.tools).toBeUndefined();
    expect(result.stats.toolSchema?.discarded).toBe('under-threshold');
  });

  it('is a no-op below the char threshold', () => {
    // 12 tiny tools that never reach the engine's minChars
    const tools = Array.from({ length: 12 }, (_, i) => tool(`t${i}`, 'tiny'));
    const cfgHigh = cfg();
    (cfgHigh.engines.toolschema as Record<string, unknown>).minChars = 100_000;
    const result = compressRequest([msg('user', 'run tests')], { config: cfgHigh, tools, recordStats: false });
    expect(result.tools).toBeUndefined();
    expect(result.stats.toolSchema?.discarded).toBe('under-threshold');
  });

  it('applyToolSchemaFilter preserves original order and is deterministic', () => {
    const tools = MANY_TOOLS.slice(0, 16);
    const messages = [msg('user', 'read the file and search the web')];
    const first = applyToolSchemaFilter(tools, messages, { maxTools: 6 });
    const second = applyToolSchemaFilter(tools, messages, { maxTools: 6 });
    expect(first.tools.map(t => t.function.name)).toEqual(second.tools.map(t => t.function.name));
    // Order is a subsequence of the original.
    let cursor = 0;
    for (const kept of first.tools) {
      while (cursor < tools.length && tools[cursor].function.name !== kept.function.name) cursor += 1;
      expect(cursor).toBeLessThan(tools.length);
      cursor += 1;
    }
    expect(first.keptCount).toBe(6);
    expect(first.dropped.length).toBe(10);
  });

  it('detects a dropped tool call for fail-open recovery', () => {
    expect(droppedToolCalled(new Set(['send_email']), [{ function: { name: 'send_email' } }])).toBe(true);
    expect(droppedToolCalled(new Set(['send_email']), [{ function: { name: 'read_file' } }])).toBe(false);
    expect(droppedToolCalled(new Set(), [{ function: { name: 'send_email' } }])).toBe(false);
  });
});
