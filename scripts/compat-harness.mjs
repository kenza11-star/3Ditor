// Compatibility harness: local server + fake editor + real third-party MCP clients.
// Usage: CLIS=/tmp/clis/node_modules/.bin node scripts/compat-harness.mjs <check...>   (checks: inspector claude gemini codex mcp-remote)
import http from 'http';
import { spawnSync, spawn } from 'child_process';
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
const require = createRequire(import.meta.url);
process.env.MESHEDITOR_ALLOW_MEMORY_STORE = '1';
const { route } = require('../lib/dev-router.js');
const PORT = 8799; const BASE = `http://127.0.0.1:${PORT}`;
const bin = process.env.CLIS || '/tmp/clis/node_modules/.bin';
const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
const server = http.createServer((q, r) => route(q, r).then((h) => { if (h === false) { r.statusCode = 404; r.end(); } }).catch((e) => { r.statusCode = 500; r.end(String(e)); }));
await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const api = async (p, o = {}, c) => (await fetch(BASE + p, { ...o, headers: { 'Content-Type': 'application/json', ...(c ? { 'X-Session-Id': c.sessionId, Authorization: `Bearer ${c.editorKey}` } : {}) } })).json();
const creds = await api('/api/relay/session', { method: 'POST', body: '{}' });
let ran = [];
(async () => { await api('/api/relay/register', { method: 'POST', body: JSON.stringify({ tools: [{ name: 'modeler_create_primitive', description: 'x' }] }) }, creds);
  for (;;) { const r = await api('/api/relay/poll?wait=1', {}, creds).catch(() => ({})); for (const c of r.commands || []) { ran.push(c.command); const result = c.command === 'capture_viewport_screenshot' ? { dataUrl: PNG, width: 1, height: 1 } : { ok: true, echo: c.args }; await api('/api/relay/result', { method: 'POST', body: JSON.stringify({ id: c.id, ok: true, result, revision: ran.length }) }, creds); } } })();
await new Promise((r) => setTimeout(r, 600));
const urlSecret = creds.mcpUrl.replace(/^https:/, 'http:');
const env = { ...process.env, BASE, SESSION_ID: creds.sessionId, EDITOR_KEY: creds.editorKey };
const home = fs.mkdtempSync('/tmp/home-'); env.HOME = home; env.XDG_CONFIG_HOME = path.join(home, '.config');
const run = (cmd, args, extra = {}, t = 60000) => new Promise((resolve) => {
  const c = spawn(cmd, args, { env: { ...env, ...extra } }); let o = '';
  const timer = setTimeout(() => { c.kill('SIGKILL'); o += '\n[harness: timed out]'; }, t);
  c.stdout.on('data', (d) => (o += d)); c.stderr.on('data', (d) => (o += d));
  c.on('close', (code) => { clearTimeout(timer); resolve({ code, out: o.replace(/\x1b\[[0-9;]*m/g, '').trim().slice(0, 1500) }); });
});
const show = (name, x) => console.log(`\n=== ${name} (exit ${x.code}) ===\n${x.out}`);
const fakebin = fs.mkdtempSync('/tmp/fakebin-');
fs.writeFileSync(path.join(fakebin, 'xdg-open'), `#!/bin/sh\nexec node ${path.resolve('scripts/auto-approve.js')} "$1"\n`, { mode: 0o755 });
env.PATH = `${fakebin}:${process.env.PATH}`; env.GEMINI_CLI_TRUST_WORKSPACE = 'true'; env.BROWSER = path.resolve('scripts/auto-approve.js');
fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
const checks = process.argv.slice(2);
const mint = async () => { // OAuth access token via the full flow, for header-based clients
  const reg = await (await fetch(BASE + '/api/oauth/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ client_name: 'harness', redirect_uris: ['http://127.0.0.1:1/cb'] }) })).json();
  const verifier = 'v'.repeat(50); const ch = (await import('crypto')).createHash('sha256').update(verifier).digest('base64url');
  const pc = (await api('/api/relay/paircode', { method: 'POST', body: '{}' }, creds)).code;
  const a = await fetch(BASE + '/api/oauth/authorize', { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ client_id: reg.client_id, redirect_uri: 'http://127.0.0.1:1/cb', state: 's', code_challenge: ch, resource: BASE + '/api/mcp', pair_code: pc, decision: 'approve', perm_read: 'on', perm_create: 'on', perm_modify: 'on' }) });
  const code = new URL(a.headers.get('location')).searchParams.get('code');
  return (await (await fetch(BASE + '/api/oauth/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, client_id: reg.client_id, redirect_uri: 'http://127.0.0.1:1/cb', code_verifier: verifier }) })).json()).access_token;
};

if (checks.includes('inspector')) {
  const tok = await mint();
  show('inspector tools/list (OAuth bearer)', await run(`${bin}/mcp-inspector`, ['--cli', `${BASE}/api/mcp`, '--transport', 'http', '--header', `Authorization: Bearer ${tok}`, '--method', 'tools/list']));
  show('inspector tools/call screenshot (image content, secret URL)', await run(`${bin}/mcp-inspector`, ['--cli', urlSecret, '--transport', 'http', '--method', 'tools/call', '--tool-name', 'mesheditor_screenshot']));
  show('inspector no credentials -> must be 401', await run(`${bin}/mcp-inspector`, ['--cli', `${BASE}/api/mcp`, '--transport', 'http', '--method', 'tools/list']));
}
if (checks.includes('claude')) {
  show('claude mcp add (secret URL)', await run(`${bin}/claude`, ['mcp', 'add', '--transport', 'http', 'mesh-url', urlSecret]));
  show('claude mcp add (OAuth endpoint)', await run(`${bin}/claude`, ['mcp', 'add', '--transport', 'http', 'mesh-oauth', `${BASE}/api/mcp`]));
  show('claude mcp list (health check)', await run(`${bin}/claude`, ['mcp', 'list'], {}, 90000));
}
if (checks.includes('gemini')) {
  show('gemini mcp add (secret URL)', await run(`${bin}/gemini`, ['mcp', 'add', '--transport', 'http', 'mesh-url', urlSecret]));
  show('gemini mcp add (OAuth endpoint)', await run(`${bin}/gemini`, ['mcp', 'add', '--transport', 'http', 'mesh-oauth', `${BASE}/api/mcp`]));
  show('gemini mcp list (health check)', await run(`${bin}/gemini`, ['mcp', 'list'], {}, 90000));
}
if (checks.includes('codex')) {
  
  show('codex mcp add (OAuth endpoint, auto-approved)', await run(`${bin}/codex`, ['mcp', 'add', 'mesh-oauth', '--url', `${BASE}/api/mcp`], { CODEX_HOME: path.join(home, '.codex') }, 40000));
  show('codex mcp list', await run(`${bin}/codex`, ['mcp', 'list'], { CODEX_HOME: path.join(home, '.codex') }));
}
if (checks.includes('mcp-remote')) {
  // stdio bridge used by Cursor / Windsurf / Cline / VS Code style configs; full OAuth with auto-approving $BROWSER.
  const init = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } }) + '\n';
  const list = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n';
  const call = JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'mesheditor_get_scene_info', arguments: {} } }) + '\n';
  const p = spawn(`${bin}/mcp-remote`, [`${BASE}/api/mcp`, '--allow-http', '--transport', 'http-only'], { env: { ...env, BROWSER: path.resolve('scripts/auto-approve.js') }, stdio: ['pipe', 'pipe', 'pipe'] });
  let out = ''; let err = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
  setTimeout(() => p.stdin.write(init), 1500);
  setTimeout(() => p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n' + list + call), 25000);
  await new Promise((r) => setTimeout(r, 45000)); p.kill();
  console.log('\n=== mcp-remote OAuth bridge ===\nstdout:', out.slice(0, 900), '\nstderr tail:', err.replace(/\x1b\[[0-9;]*m/g, '').slice(-700));
}
console.log('\neditor commands executed:', ran.join(',') || '(none)');
server.close(); process.exit(0);
