import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import type { Express } from 'express';
import { createApp } from '../../app.js';
import { initDb, getDb, setSetting } from '../../db/index.js';
import { mintDashboardToken } from '../helpers/auth.js';
import { AGENTROUTER_UPSTREAM_API_SETTING } from '../../lib/upstream-api.js';

async function request(app: Express, method: string, path: string, body: unknown, token: string) {
  const server = app.listen(0, '127.0.0.1');
  if (!server.listening) await new Promise<void>(resolve => server.once('listening', () => resolve()));
  const addr = server.address() as { port: number };
  const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const raw = await res.text();
  server.close();
  let json: unknown = null;
  try { json = JSON.parse(raw); } catch { /* non-JSON body */ }
  return { status: res.status, body: json };
}

// Platform-default upstream wire (che.46, generalized in che.55). GET now
// advertises which providers can switch wires (`platforms`) so the dashboard
// only renders a row for providers the operator actually configured. PUT keeps
// the old single-provider shape (`{ agentrouter: 'chat' }`) and echoes the same
// `platforms` array as GET, so the client cache never drifts.
describe('/api/settings/upstream-api', () => {
  let app: Express;
  let token: string;

  beforeAll(() => {
    process.env.ENCRYPTION_KEY = '0'.repeat(64);
    initDb(':memory:');
    app = createApp();
    token = mintDashboardToken();
  });

  afterEach(() => {
    setSetting(AGENTROUTER_UPSTREAM_API_SETTING, '');
  });

  it('reports the platform default and the multi-protocol platforms list', async () => {
    const { status, body } = await request(app, 'GET', '/api/settings/upstream-api', undefined, token) as { status: number; body: any };
    expect(status).toBe(200);
    expect(body.agentrouter).toBe('responses');
    expect(body.platforms).toContain('agentrouter');
  });

  it('stores { agentrouter: "chat" } exactly as before and echoes platforms', async () => {
    const put = await request(app, 'PUT', '/api/settings/upstream-api', { agentrouter: 'chat' }, token) as { status: number; body: any };
    expect(put.status).toBe(200);
    expect(put.body.agentrouter).toBe('chat');
    expect(put.body.platforms).toEqual(['agentrouter']);

    const get = await request(app, 'GET', '/api/settings/upstream-api', undefined, token) as { status: number; body: any };
    expect(get.body.agentrouter).toBe('chat');
    expect(get.body.platforms).toEqual(['agentrouter']);
  });

  it('rejects a wire a platform does not serve and leaves the setting untouched', async () => {
    await request(app, 'PUT', '/api/settings/upstream-api', { agentrouter: 'chat' }, token);
    const { status } = await request(app, 'PUT', '/api/settings/upstream-api', { agentrouter: 'grpc' }, token) as { status: number };
    expect(status).toBe(400);
    const row = getDb().prepare('SELECT value FROM settings WHERE key = ?').get(AGENTROUTER_UPSTREAM_API_SETTING) as { value: string } | undefined;
    expect(row?.value).toBe('chat');
  });
});
