// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const core = require('../../lib/relay-core');
const mcpHandler = require('../../api/mcp/[token].js');
const relayHandler = require('../../api/relay/[action].js');
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

let server: http.Server; let base = '';
async function api(path: string, opts: any = {}, creds?: { id: string; key: string }) {
  const r = await fetch(base + path, { ...opts, headers: { 'Content-Type': 'application/json', ...(creds ? { 'X-Session-Id': creds.id, Authorization: `Bearer ${creds.key}` } : {}), ...(opts.headers || {}) } });
  return { status: r.status, body: await r.json().catch(() => ({})) };
}
/** Fake editor: polls and answers commands. */
function startEditor(creds: any, handlerFn: (c: any) => any, executed: string[]) {
  let on = true;
  (async () => {
    await api('/api/relay/register', { method: 'POST', body: JSON.stringify({ tools: [{ name: 'modeler_create_primitive', description: 'cube' }, { name: 'modeler_execute_babylon_code', description: 'x' }] }) }, creds);
    while (on) {
      const r = await api('/api/relay/poll?wait=1', {}, creds);
      for (const c of r.body.commands || []) {
        executed.push(c.id);
        try { const result = await handlerFn(c); await api('/api/relay/result', { method: 'POST', body: JSON.stringify({ id: c.id, ok: true, result }) }, creds); }
        catch (e: any) { await api('/api/relay/result', { method: 'POST', body: JSON.stringify({ id: c.id, ok: false, error: e.message }) }, creds); }
      }
    }
  })();
  return () => { on = false; };
}
async function pair() {
  const s = await api('/api/relay/session', { method: 'POST', body: JSON.stringify({ title: 't' }) });
  const url = new URL(s.body.mcpUrl);
  return { creds: { id: s.body.sessionId, key: s.body.editorKey }, mcpPath: url.pathname, token: url.pathname.split('/').pop() };
}
async function connect(path: string) {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(base + path)));
  return c;
}

beforeAll(async () => {
  core.setStore(new core.MemoryStore());
  server = http.createServer(async (req: any, res) => {
    const u = new URL(req.url!, 'http://x');
    const parts = u.pathname.split('/').filter(Boolean);
    req.query = Object.fromEntries(u.searchParams);
    let raw = ''; for await (const ch of req) raw += ch;
    req.body = raw ? JSON.parse(raw) : undefined;
    if (parts[1] === 'mcp') { req.query.token = parts[2]; return mcpHandler(req, res); }
    req.query.action = parts[2]; return relayHandler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(() => server.close());

describe('Remote MCP over Streamable HTTP', () => {
  it('rejects bad token with 401 and never reports connected', async () => {
    const r = await fetch(base + '/api/mcp/bogus', { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(r.status).toBe(401);
    const e = await api('/api/relay/poll?wait=0', {}, { id: 'nope', key: 'nope' });
    expect(e.status).toBe(401);
  });

  it('initializes, lists tools, reports offline when editor silent', async () => {
    const { mcpPath } = await pair();
    const c = await connect(mcpPath);
    const tools = (await c.listTools()).tools.map((t) => t.name);
    expect(tools).toContain('mesheditor_batch');
    const st: any = await c.callTool({ name: 'mesheditor_status', arguments: {} });
    expect(JSON.parse(st.content[0].text).editorOnline).toBe(false);
    const r: any = await c.callTool({ name: 'mesheditor_get_scene_info', arguments: {} });
    expect(r.isError).toBe(true);
    expect(r.content[0].text).toMatch(/offline/i);
    await c.close();
  });

  it('executes real command round trip and batch', async () => {
    const { mcpPath, creds } = await pair(); const executed: string[] = [];
    const stop = startEditor(creds, (c) => (c.command === 'batch' ? { results: c.args.operations.map((o: any) => o.toolName), n: c.args.operations.length } : { echo: c.command, args: c.args }), executed);
    await new Promise((r) => setTimeout(r, 600));
    const c = await connect(mcpPath);
    const st: any = await c.callTool({ name: 'mesheditor_status', arguments: {} });
    expect(JSON.parse(st.content[0].text).editorOnline).toBe(true);
    const one: any = await c.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_create_primitive', arguments: { type: 'box' } } });
    expect(JSON.parse(one.content[0].text).args.toolName).toBe('modeler_create_primitive');
    const b: any = await c.callTool({ name: 'mesheditor_batch', arguments: { operations: [{ toolName: 'modeler_create_primitive' }, { toolName: 'modeler_transform_mesh' }] } });
    expect(JSON.parse(b.content[0].text).n).toBe(2);
    expect(new Set(executed).size).toBe(executed.length); // each command delivered once
    stop(); await c.close();
  });

  it('blocks arbitrary code tool, delete permission, and emergency stop', async () => {
    const { mcpPath, creds } = await pair(); const executed: string[] = [];
    const stop = startEditor(creds, () => ({ ok: 1 }), executed);
    await new Promise((r) => setTimeout(r, 600));
    const c = await connect(mcpPath);
    const code: any = await c.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_execute_babylon_code', arguments: { code: '1' } } });
    expect(code.isError).toBe(true);
    const del: any = await c.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_delete_mesh' } });
    expect(del.isError).toBe(true); expect(del.content[0].text).toMatch(/Permission/);
    await api('/api/relay/control', { method: 'POST', body: JSON.stringify({ stopped: true }) }, creds);
    const blocked: any = await c.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_create_primitive' } });
    expect(blocked.isError).toBe(true); expect(blocked.content[0].text).toMatch(/Emergency stop/);
    const read: any = await c.callTool({ name: 'mesheditor_get_scene_info', arguments: {} });
    expect(read.isError).toBeFalsy();
    stop(); await c.close();
  });

  it('rejects duplicate results and expires sessions after disconnect', async () => {
    const { mcpPath, creds } = await pair();
    const store = core.getStore();
    const s = await core.loadSession(store, creds.id);
    await core.saveSession(store, { ...s, lastSeen: Date.now() });
    const p = core.dispatch(store, s, { command: 'get_scene_info', args: {}, kind: 'read', timeoutMs: 3000 });
    await new Promise((r) => setTimeout(r, 200));
    const claimed = await api('/api/relay/poll?wait=1', {}, creds);
    const id = claimed.body.commands[0].id;
    const a = await api('/api/relay/result', { method: 'POST', body: JSON.stringify({ id, ok: true, result: { v: 1 } }) }, creds);
    const b = await api('/api/relay/result', { method: 'POST', body: JSON.stringify({ id, ok: true, result: { v: 2 } }) }, creds);
    expect(a.body.accepted).toBe(true); expect(b.body.accepted).toBe(false);
    expect(await p).toEqual({ v: 1 });
    await api('/api/relay/disconnect', { method: 'POST', body: '{}' }, creds);
    const r = await fetch(base + mcpPath, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(r.status).toBe(401);
  });

  it('times out cleanly when editor never answers', async () => {
    const { creds } = await pair(); const store = core.getStore();
    const s = await core.loadSession(store, creds.id);
    await core.saveSession(store, { ...s, lastSeen: Date.now() });
    await expect(core.dispatch(store, s, { command: 'get_scene_info', args: {}, kind: 'read', timeoutMs: 700 })).rejects.toThrow(/Timed out/);
  });
});

describe('Pairing rate limit', () => {
  it('returns 429 after too many session creations from one client', async () => {
    let last = 0;
    for (let i = 0; i < 14; i++) last = (await api('/api/relay/session', { method: 'POST', body: '{}' })).status;
    expect(last).toBe(429);
  });
});
