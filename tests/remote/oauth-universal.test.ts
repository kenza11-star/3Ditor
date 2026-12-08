// @vitest-environment node
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import http from 'http';
import crypto from 'crypto';
import { createRequire } from 'module';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const require = createRequire(import.meta.url);
const core = require('../../lib/relay-core');
const { route } = require('../../lib/dev-router');

let server: http.Server; let base = '';
type Creds = { id: string; key: string };
const hdr = (c: Creds) => ({ 'X-Session-Id': c.id, Authorization: `Bearer ${c.key}`, 'Content-Type': 'application/json' });
const post = (p: string, body: any, headers: any = { 'Content-Type': 'application/json' }) => fetch(base + p, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const form = (o: any) => new URLSearchParams(o).toString();
const FORM = { 'Content-Type': 'application/x-www-form-urlencoded' };

let revision = 0;
function editor(c: Creds, onCmd?: (cmd: any) => any) {
  let on = true; const ran: any[] = [];
  (async () => {
    await fetch(base + '/api/relay/register', { method: 'POST', headers: hdr(c), body: JSON.stringify({ tools: [{ name: 'modeler_create_primitive', description: 'x' }] }) });
    while (on) {
      const r = await (await fetch(`${base}/api/relay/poll?wait=1&rev=${revision}`, { headers: hdr(c) })).json();
      for (const cmd of r.commands || []) {
        ran.push(cmd);
        if (cmd.kind !== 'read') revision++;
        const result = onCmd ? await onCmd(cmd) : { ok: true };
        await fetch(base + '/api/relay/result', { method: 'POST', headers: hdr(c), body: JSON.stringify({ id: cmd.id, ok: true, result, revision }) });
      }
    }
  })();
  return { ran, stop: () => { on = false; } };
}
async function newSession(): Promise<Creds> {
  const s = await (await post('/api/relay/session', {})).json();
  return { id: s.sessionId, key: s.editorKey };
}
const pkce = () => { const v = crypto.randomBytes(48).toString('base64url'); return { v, c: crypto.createHash('sha256').update(v).digest('base64url') }; };
async function register(name = 'test-client', redirect = 'http://127.0.0.1:9999/cb', method = 'none') {
  const r = await post('/api/oauth/register', { client_name: name, redirect_uris: [redirect], token_endpoint_auth_method: method });
  return { status: r.status, body: await r.json() };
}
async function authorize(creds: Creds, clientId: string, redirect: string, challenge: string, perms: string[] = ['read', 'create', 'modify', 'export'], pairOverride?: string) {
  const pc = (await (await fetch(base + '/api/relay/paircode', { method: 'POST', headers: hdr(creds), body: '{}' })).json()).code;
  const f: any = { client_id: clientId, redirect_uri: redirect, state: 's1', code_challenge: challenge, resource: base + '/api/mcp', pair_code: pairOverride ?? pc, decision: 'approve' };
  for (const p of perms) f[`perm_${p}`] = 'on';
  return fetch(base + '/api/oauth/authorize', { method: 'POST', headers: FORM, body: form(f), redirect: 'manual' });
}
async function getTokens(creds: Creds, name: string, perms?: string[]) {
  const redirect = 'http://127.0.0.1:9999/cb';
  const reg = await register(name, redirect);
  const { v, c } = pkce();
  const a = await authorize(creds, reg.body.client_id, redirect, c, perms);
  const code = new URL(a.headers.get('location')!).searchParams.get('code')!;
  const t = await post('/api/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: reg.body.client_id, code_verifier: v }), FORM);
  return { clientId: reg.body.client_id, ...(await t.json()) };
}
async function mcpClient(token: string) {
  const c = new Client({ name: 't', version: '1' });
  await c.connect(new StreamableHTTPClientTransport(new URL(base + '/api/mcp'), { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
  return c;
}
const J = (r: any) => JSON.parse(r.content[0].text);
const call = (c: Client, args: any) => c.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_create_primitive', ...args } }) as Promise<any>;

beforeAll(async () => {
  core.setStore(new core.MemoryStore());
  server = http.createServer(async (req: any, res) => { try { await route(req, res); } catch (e: any) { res.statusCode = 500; res.end(String(e)); } });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
});
afterAll(() => server.close());

describe('MCP authorization spec conformance', () => {
  it('serves protected-resource and AS metadata, and challenges with WWW-Authenticate', async () => {
    const rm = await (await fetch(base + '/.well-known/oauth-protected-resource/api/mcp')).json();
    expect(rm.resource).toBe(base + '/api/mcp');
    expect(rm.authorization_servers).toEqual([base]);
    const as = await (await fetch(base + '/.well-known/oauth-authorization-server')).json();
    expect(as.code_challenge_methods_supported).toEqual(['S256']);
    expect(as.registration_endpoint).toBe(base + '/api/oauth/register');
    const r = await post('/api/mcp', { jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }, { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' });
    expect(r.status).toBe(401);
    expect(r.headers.get('www-authenticate')).toContain('resource_metadata="' + base + '/.well-known/oauth-protected-resource/api/mcp"');
    const pre = await fetch(base + '/api/mcp', { method: 'OPTIONS' });
    expect(pre.status).toBe(204);
    expect(pre.headers.get('access-control-allow-headers')).toMatch(/Authorization/);
  });

  it('official SDK client completes discovery + dynamic registration + PKCE end to end', async () => {
    const creds = await newSession(); const ed = editor(creds);
    await new Promise((r) => setTimeout(r, 500));
    let info: any, tokens: any, verifier = '', authUrl: URL | null = null;
    const provider: any = {
      get redirectUrl() { return 'http://127.0.0.1:9999/cb'; },
      get clientMetadata() { return { client_name: 'sdk-oauth-client', redirect_uris: ['http://127.0.0.1:9999/cb'], token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] }; },
      clientInformation: () => info, saveClientInformation: (i: any) => { info = i; },
      tokens: () => tokens, saveTokens: (t: any) => { tokens = t; },
      saveCodeVerifier: (v: string) => { verifier = v; }, codeVerifier: () => verifier,
      redirectToAuthorization: (u: URL) => { authUrl = u; },
    };
    const transport = new StreamableHTTPClientTransport(new URL(base + '/api/mcp'), { authProvider: provider });
    const c = new Client({ name: 'sdk', version: '1' });
    await expect(c.connect(transport)).rejects.toThrow(/Unauthorized/i);
    expect(authUrl).not.toBeNull();
    const page = await fetch(authUrl!.toString());
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('sdk-oauth-client');
    expect(authUrl!.searchParams.get('code_challenge_method')).toBe('S256');
    const pc = (await (await fetch(base + '/api/relay/paircode', { method: 'POST', headers: hdr(creds), body: '{}' })).json()).code;
    const q = authUrl!.searchParams;
    const a = await fetch(base + '/api/oauth/authorize', { method: 'POST', headers: FORM, redirect: 'manual', body: form({ client_id: q.get('client_id'), redirect_uri: q.get('redirect_uri'), state: q.get('state') || '', code_challenge: q.get('code_challenge'), resource: q.get('resource') || '', pair_code: pc, decision: 'approve', perm_read: 'on', perm_create: 'on', perm_modify: 'on' }) });
    expect(a.status).toBe(303);
    const loc = new URL(a.headers.get('location')!);
    expect(loc.searchParams.get('iss')).toBe(base);
    await transport.finishAuth(loc.searchParams.get('code')!);
    const c2 = new Client({ name: 'sdk', version: '1' });
    await c2.connect(new StreamableHTTPClientTransport(new URL(base + '/api/mcp'), { authProvider: provider }));
    const tools = (await c2.listTools()).tools;
    expect(tools.map((t) => t.name)).toContain('mesheditor_screenshot');
    expect(tools.find((t) => t.name === 'mesheditor_get_scene_info')!.annotations?.readOnlyHint).toBe(true);
    const r = await call(c2, { arguments: { type: 'box' } });
    expect(r.isError).toBeFalsy();
    expect(ed.ran.length).toBeGreaterThan(0);
    ed.stop(); await c2.close();
  });

  it('rejects bad pairing code, plain PKCE, wrong verifier, redirect mismatch, code replay', async () => {
    const creds = await newSession();
    const redirect = 'http://127.0.0.1:9999/cb';
    const reg = await register('sec', redirect);
    const { v, c } = pkce();
    expect((await authorize(creds, reg.body.client_id, redirect, c, undefined, '000-000-000')).status).toBe(400);
    const g = await fetch(`${base}/api/oauth/authorize?` + form({ response_type: 'code', client_id: reg.body.client_id, redirect_uri: redirect, code_challenge: 'x'.repeat(43), code_challenge_method: 'plain', state: 'a' }), { redirect: 'manual' });
    expect(g.status).toBe(302); expect(g.headers.get('location')).toContain('error=invalid_request');
    const bad = await fetch(`${base}/api/oauth/authorize?` + form({ response_type: 'code', client_id: reg.body.client_id, redirect_uri: 'http://evil.example/cb', code_challenge: c, code_challenge_method: 'S256' }), { redirect: 'manual' });
    expect(bad.status).toBe(400);
    const a = await authorize(creds, reg.body.client_id, redirect, c);
    const code = new URL(a.headers.get('location')!).searchParams.get('code')!;
    const wrong = await post('/api/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: reg.body.client_id, code_verifier: pkce().v }), FORM);
    expect(wrong.status).toBe(400);
    const replay = await post('/api/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: reg.body.client_id, code_verifier: v }), FORM);
    expect(replay.status).toBe(400); // code was consumed by the failed attempt: single use
    expect((await register('x', 'javascript:alert(1)')).status).toBe(400);
  });

  it('supports confidential clients (client_secret_post) and refresh rotation', async () => {
    const creds = await newSession();
    const redirect = 'http://127.0.0.1:9999/cb';
    const reg = await register('conf', redirect, 'client_secret_post');
    expect(reg.body.client_secret).toBeTruthy();
    const { v, c } = pkce();
    const code = new URL((await authorize(creds, reg.body.client_id, redirect, c)).headers.get('location')!).searchParams.get('code')!;
    const noSecret = await post('/api/oauth/token', form({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: reg.body.client_id, code_verifier: v }), FORM);
    expect(noSecret.status).toBe(401);
    const { v: v2, c: c2 } = pkce();
    const code2 = new URL((await authorize(creds, reg.body.client_id, redirect, c2)).headers.get('location')!).searchParams.get('code')!;
    const ok = await (await post('/api/oauth/token', form({ grant_type: 'authorization_code', code: code2, redirect_uri: redirect, client_id: reg.body.client_id, client_secret: reg.body.client_secret, code_verifier: v2 }), FORM)).json();
    expect(ok.access_token).toBeTruthy();
    const r1 = await (await post('/api/oauth/token', form({ grant_type: 'refresh_token', refresh_token: ok.refresh_token, client_id: reg.body.client_id, client_secret: reg.body.client_secret }), FORM)).json();
    expect(r1.access_token).toBeTruthy();
    const again = await post('/api/oauth/token', form({ grant_type: 'refresh_token', refresh_token: ok.refresh_token, client_id: reg.body.client_id, client_secret: reg.body.client_secret }), FORM);
    expect(again.status).toBe(400);
  });
});

describe('Per-client permissions, concurrency and conflict prevention', () => {
  it('enforces per-client permissions live and supports revocation', async () => {
    const creds = await newSession(); const ed = editor(creds);
    await new Promise((r) => setTimeout(r, 500));
    const t = await getTokens(creds, 'readonly-bot', ['read']);
    const c = await mcpClient(t.access_token);
    expect((await call(c, { arguments: {} })).isError).toBe(true);
    const info: any = await c.callTool({ name: 'mesheditor_get_scene_info', arguments: {} });
    expect(info.isError).toBeFalsy();
    const clients = (await (await fetch(base + '/api/relay/clients', { headers: hdr(creds) })).json()).clients;
    expect(clients.map((x: any) => x.name)).toContain('readonly-bot');
    const gid = clients.find((x: any) => x.name === 'readonly-bot').id;
    await fetch(base + '/api/relay/client-control', { method: 'POST', headers: hdr(creds), body: JSON.stringify({ id: gid, permissions: { create: true } }) });
    expect((await call(c, { arguments: { type: 'box' } })).isError).toBeFalsy();
    await fetch(base + '/api/relay/client-control', { method: 'POST', headers: hdr(creds), body: JSON.stringify({ id: gid, revoke: true }) });
    const after = await fetch(base + '/api/mcp', { method: 'POST', headers: { Authorization: `Bearer ${t.access_token}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(after.status).toBe(401);
    ed.stop(); await c.close().catch(() => undefined);
  });

  it('prevents two clients editing at once (write lease), but allows concurrent reads', async () => {
    const creds = await newSession(); const ed = editor(creds);
    await new Promise((r) => setTimeout(r, 500));
    const a = await mcpClient((await getTokens(creds, 'client-A')).access_token);
    const b = await mcpClient((await getTokens(creds, 'client-B')).access_token);
    expect((await call(a, { arguments: { type: 'box' } })).isError).toBeFalsy();
    const blocked = await call(b, { arguments: { type: 'sphere' } });
    expect(blocked.isError).toBe(true);
    expect(blocked.content[0].text).toMatch(/CONFLICT.*client-A/);
    const read: any = await b.callTool({ name: 'mesheditor_get_scene_info', arguments: {} });
    expect(read.isError).toBeFalsy();
    const st = J(await b.callTool({ name: 'mesheditor_status', arguments: {} }));
    expect(st.writeLockHeldBy).toBe('client-A');
    expect((await call(a, { arguments: { type: 'box' } })).isError).toBeFalsy(); // same client keeps the lease
    ed.stop(); await a.close(); await b.close();
  });

  it('deduplicates by requestId and detects stale expectedRevision', async () => {
    const creds = await newSession(); let n = 0; const ed = editor(creds, () => ({ n: ++n }));
    await new Promise((r) => setTimeout(r, 500));
    const c = await mcpClient((await getTokens(creds, 'idem')).access_token);
    const r1 = J(await call(c, { requestId: 'req-1', arguments: { type: 'box' } }));
    const r2 = J(await call(c, { requestId: 'req-1', arguments: { type: 'box' } }));
    expect(r2.deduplicated).toBe(true); expect(r2.n).toBe(r1.n); expect(n).toBe(1);
    const stale = await call(c, { expectedRevision: r1.sceneRevision - 1, arguments: { type: 'box' } });
    expect(stale.isError).toBe(true); expect(stale.content[0].text).toMatch(/scene changed/);
    const fresh = await call(c, { expectedRevision: r1.sceneRevision, arguments: { type: 'box' } });
    expect(fresh.isError).toBeFalsy();
    ed.stop(); await c.close();
  });

  it('legacy secret-URL credential still works and never needs an AI provider key', async () => {
    const s = await (await post('/api/relay/session', {})).json();
    const creds = { id: s.sessionId, key: s.editorKey }; const ed = editor(creds);
    await new Promise((r) => setTimeout(r, 500));
    const c = new Client({ name: 'legacy', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(s.mcpUrl.replace(/^https:\/\/[^/]+/, base))));
    expect(J(await c.callTool({ name: 'mesheditor_status', arguments: {} })).editorOnline).toBe(true);
    ed.stop(); await c.close();
  });
});
