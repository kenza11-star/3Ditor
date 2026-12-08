// End-to-end acceptance run: built app in headless Chromium + local relay API + real MCP SDK client.
// Usage: node scripts/e2e-remote.mjs   (needs `npm run build` first; set CHROMIUM_PATH if needed)
import http from 'http';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { createRequire } from 'module';
import { chromium } from '@playwright/test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
const require = createRequire(import.meta.url);
process.env.MESHEDITOR_ALLOW_MEMORY_STORE = '1';
const core = require('../lib/relay-core');
const { route } = require('../lib/dev-router');
const dist = path.resolve('dist');
const mime = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.map': 'application/json' };
const out = process.env.E2E_OUT || '/tmp/e2e';
fs.mkdirSync(out, { recursive: true });

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x'); const parts = u.pathname.split('/').filter(Boolean);
  if (parts[0] === 'api' || parts[0] === '.well-known') { if ((await route(req, res)) !== false) return; }
  let f = path.join(dist, u.pathname === '/' ? 'index.html' : u.pathname);
  if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(dist, 'index.html');
  res.setHeader('Content-Type', mime[path.extname(f)] || 'application/octet-stream'); fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(0, r));
const base = `http://127.0.0.1:${server.address().port}`;
const results = []; const check = (n, ok, d = '') => { results.push({ n, ok, d }); console.log(`${ok ? 'PASS' : 'FAIL'}  ${n} ${d}`); };

const exe = process.env.CHROMIUM_PATH || '/opt/pw-browsers/chromium-1243/chrome-linux64/chrome';
const browser = await chromium.launch({ executablePath: fs.existsSync(exe) ? exe : undefined, args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--no-sandbox'] });
const ctx = await browser.newContext({ viewport: { width: 393, height: 800 }, acceptDownloads: true, hasTouch: true, isMobile: true });
const page = await ctx.newPage();
const errors = []; page.on('pageerror', (e) => errors.push(String(e)));
await page.route(/^https?:\/\/(?!127\.0\.0\.1).*/, (r) => r.abort());
await page.goto(base, { waitUntil: 'domcontentloaded', timeout: 90000 });
await page.waitForSelector('#btnConnectClaude', { state: 'attached', timeout: 60000 });
check('Connect Claude menu entry present', true);
await page.evaluate(() => document.getElementById('btnConnectClaude').click());
await page.waitForSelector('#dialog-connect-claude');
await page.keyboard.press('Escape'); // dismiss first-run help overlay like a user would
await new Promise((r) => setTimeout(r, 500));
check('status before pairing is not "connected"', (await page.textContent('#ccBadge')) === 'Not paired');
await page.click('#ccPair');
await page.waitForFunction(() => document.getElementById('ccBadge').textContent.includes('Connected (verified)'), null, { timeout: 20000 });
check('verified status after heartbeat', true);
const mcpUrl = (await page.inputValue('#ccUrl')).replace(/^https:/, 'http:');
check('MCP URL generated', /\/api\/mcp\/.{20,}/.test(mcpUrl));

const client = new Client({ name: 'claude-sim', version: '1' });
await client.connect(new StreamableHTTPClientTransport(new URL(mcpUrl)));
const tools = (await client.listTools()).tools.map((t) => t.name);
check('MCP tool discovery', tools.includes('mesheditor_batch') && tools.includes('mesheditor_export'), tools.length + ' tools');
const J = (r) => JSON.parse(r.content.find((c) => c.type === 'text').text);

const b = J(await client.callTool({ name: 'mesheditor_batch', arguments: { operations: [
  { toolName: 'modeler_create_primitive', arguments: { name: 'Body', type: 'sphere', size: 2, color: '#d33' } },
  { toolName: 'modeler_create_primitive', arguments: { name: 'Base', type: 'cylinder', size: 2, position: { x: 0, y: -1.2, z: 0 } } },
] } }));
check('batch created real objects', b.failed === 0 && b.executed === 2);
const inEditor = await page.evaluate(() => (window.__me || null));
const info = JSON.stringify(J(await client.callTool({ name: 'mesheditor_get_scene_info', arguments: {} })));
check('scene info lists created meshes', info.includes('Body') && info.includes('Base'));

const mat = await client.callTool({ name: 'mesheditor_batch', arguments: { operations: [
  { toolName: 'modeler_create_material', arguments: { materialName: 'RedMetal', primaryColor: '#cc2222', metallic: 0.9, roughness: 0.25 } },
  { toolName: 'modeler_apply_material', arguments: { meshName: 'Body', materialName: 'RedMetal' } },
] } });
check('material create+apply batch executed', !mat.isError && J(mat).failed === 0, mat.isError ? mat.content[0].text.slice(0, 160) : '');
const sceneAfterMat = JSON.stringify(J(await client.callTool({ name: 'mesheditor_get_scene_info', arguments: {} })));

const shot = await client.callTool({ name: 'mesheditor_screenshot', arguments: { view: 'iso', frameAll: true } });
const img = shot.content.find((c) => c.type === 'image');
check('real viewport screenshot returned', !!img && img.data.length > 2000, img ? `${img.data.length} b64 chars` : shot.content[0].text);
if (img) fs.writeFileSync(path.join(out, 'viewport.png'), Buffer.from(img.data, 'base64'));

const anim = J(await client.callTool({ name: 'mesheditor_animate', arguments: { target: 'Body', property: 'position', loop: true, keyframes: [{ frame: 0, value: [0, 0, 0] }, { frame: 30, value: [0, 1, 0] }, { frame: 60, value: [0, 0, 0] }] } }));
check('animation created and playing', anim.status === 'playing');

const [dl] = await Promise.all([page.waitForEvent('download', { timeout: 30000 }).catch(() => null), client.callTool({ name: 'mesheditor_export', arguments: { format: 'glb' } }).then((r) => { globalThis.__exp = r; })]);
const exp = J(globalThis.__exp);
check('GLB export valid', exp.valid === true && exp.meshes >= 2, JSON.stringify({ bytes: exp.bytes, meshes: exp.meshes, animations: exp.animations }));
check('GLB downloaded in browser', !!dl);
if (dl) { const p = path.join(out, 'model.glb'); await dl.saveAs(p); const b0 = fs.readFileSync(p); check('downloaded file has glTF magic', b0.slice(0, 4).toString() === 'glTF'); }

await client.callTool({ name: 'mesheditor_undo', arguments: {} });
const afterUndo = JSON.stringify(J(await client.callTool({ name: 'mesheditor_get_scene_info', arguments: {} })));
const sceneWithMat = sceneAfterMat;
check('material change visible before undo', sceneWithMat.includes('RedMetal'));
check('undo reverted the material change', !afterUndo.includes('RedMetal') && afterUndo.includes('Body'));

// --- OAuth client through the real UI: pairing code, approval, per-client list, revoke
await page.click('#ccMakeCode');
await page.waitForFunction(() => /\d{3}-\d{3}-\d{3}/.test(document.getElementById('ccCode').value));
const pairCode = await page.inputValue('#ccCode');
check('UI shows one-time pairing code', /^\d{3}-\d{3}-\d{3}$/.test(pairCode), pairCode);
const redirect = 'http://127.0.0.1:9999/cb';
const reg = await (await fetch(base + '/api/oauth/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ client_name: 'Gemini-sim', redirect_uris: [redirect] }) })).json();
const verifier = crypto.randomBytes(48).toString('base64url'); const challenge = crypto.createHash('sha256').update(verifier).digest('base64url');
const fm = new URLSearchParams({ client_id: reg.client_id, redirect_uri: redirect, state: 'x', code_challenge: challenge, resource: base + '/api/mcp', pair_code: pairCode, decision: 'approve', perm_read: 'on', perm_modify: 'on' });
const ap = await fetch(base + '/api/oauth/authorize', { method: 'POST', body: fm, redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' } });
const code = new URL(ap.headers.get('location')).searchParams.get('code');
const tk = await (await fetch(base + '/api/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: redirect, client_id: reg.client_id, code_verifier: verifier }) })).json();
check('OAuth token issued after UI-provided code', !!tk.access_token);
const oc = new Client({ name: 'oauth-client', version: '1' });
await oc.connect(new StreamableHTTPClientTransport(new URL(base + '/api/mcp'), { requestInit: { headers: { Authorization: 'Bearer ' + tk.access_token } } }));
const denied = await oc.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_create_primitive', arguments: { type: 'box' } } });
check('per-client permission enforced (create not granted)', denied.isError && /not granted/.test(denied.content[0].text));
await page.waitForFunction(() => document.getElementById('ccClients').textContent.includes('Gemini-sim'), null, { timeout: 15000 });
check('client listed in panel', true);
await page.screenshot({ path: path.join(out, 'panel-clients.png') });
await page.click('#ccClients button');
await new Promise((r) => setTimeout(r, 800));
const rv = await fetch(base + '/api/mcp', { method: 'POST', headers: { Authorization: 'Bearer ' + tk.access_token, 'content-type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
check('revoke button invalidates the client', rv.status === 401);
await oc.close().catch(() => undefined);

await page.click('#ccStop');
for (let i = 0; i < 30; i++) { if (J(await client.callTool({ name: 'mesheditor_status', arguments: {} })).stopped) break; await new Promise((r) => setTimeout(r, 100)); }
const blocked = await client.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_create_primitive', arguments: { type: 'box' } } });
check('emergency stop blocks edits', blocked.isError && /stop/i.test(blocked.content[0].text));
await page.click('#ccStop');

// Browser reconnection: go offline briefly, then back.
await ctx.setOffline(true); await page.evaluate(() => window.dispatchEvent(new Event('offline'))); await new Promise((r) => setTimeout(r, 1500));
const off = await page.textContent('#ccBadge'); check('status leaves "connected" when offline', !off.includes('verified'), off);
await ctx.setOffline(false); await page.evaluate(() => window.dispatchEvent(new Event('online')));
await page.waitForFunction(() => document.getElementById('ccBadge').textContent.includes('Connected (verified)'), null, { timeout: 60000 }).then(() => check('automatic reconnection', true), async () => { check('automatic reconnection', false, await page.evaluate(() => document.getElementById('ccBadge').textContent + ' | ' + document.getElementById('ccDetail').textContent + ' | ' + document.getElementById('ccLog').textContent.slice(-400))); });

await page.screenshot({ path: path.join(out, 'panel.png') });
await page.click('#ccDisconnect');
await new Promise((r) => setTimeout(r, 500));
const r401 = await fetch(mcpUrl, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
check('old URL rejected after disconnect', r401.status === 401);
check('no uncaught page errors', errors.length === 0, errors.slice(0, 2).join(' | '));
await browser.close(); server.close();
const failed = results.filter((r) => !r.ok); console.log(`\n${results.length - failed.length}/${results.length} passed`); process.exit(failed.length ? 1 : 0);
