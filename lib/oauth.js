'use strict';
/**
 * OAuth 2.1 authorization server + MCP protected-resource metadata, per the MCP authorization spec.
 *  - RFC 9728 protected resource metadata, RFC 8414 AS metadata, RFC 7591 dynamic client registration,
 *    PKCE (S256 only), resource indicators (RFC 8707), refresh-token rotation, RFC 7009 revocation.
 *  - There are no user accounts and no AI-provider keys. "Login" = the user proves they control the editor by
 *    entering a one-time pairing code shown in Mesh Editor, and chooses which permissions this client gets.
 */
const core = require('./relay-core');
const { sha256, rand, safeEq } = core;

const ACCESS_TTL_S = 3600;
const REFRESH_TTL_S = 60 * 60 * 24 * 30;
const CODE_TTL_S = 600;
const PAIRCODE_TTL_S = 600;
const PERM_KEYS = ['read', 'create', 'modify', 'delete', 'export'];

const kClient = (id) => `me:oc:${id}`;
const kCode = (h) => `me:ac:${h}`;
const kAccess = (h) => `me:at:${h}`;
const kRefresh = (h) => `me:rt:${h}`;
const kGrant = (id) => `me:g:${id}`;
const kGrantList = (sid) => `me:gl:${sid}`;
const kPair = (code) => `me:pc:${code}`;

function origin(req) {
  const host = req.headers['x-forwarded-host'] || req.headers.host;
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(host || '');
  const proto = req.headers['x-forwarded-proto'] || (local ? 'http' : 'https');
  return `${String(proto).split(',')[0]}://${host}`;
}
const resourceUrl = (req) => `${origin(req)}/api/mcp`;

function resourceMetadata(req) {
  return { resource: resourceUrl(req), authorization_servers: [origin(req)], bearer_methods_supported: ['header'], scopes_supported: PERM_KEYS, resource_name: 'Mesh Editor Remote MCP' };
}
function asMetadata(req) {
  const o = origin(req);
  return {
    issuer: o,
    authorization_endpoint: `${o}/api/oauth/authorize`,
    token_endpoint: `${o}/api/oauth/token`,
    registration_endpoint: `${o}/api/oauth/register`,
    revocation_endpoint: `${o}/api/oauth/revoke`,
    scopes_supported: PERM_KEYS,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
    authorization_response_iss_parameter_supported: true,
  };
}

const oauthError = (error, description, status = 400) => ({ status, body: { error, error_description: description } });

/** https, loopback http, or a custom native-app scheme. Never javascript:/data:/file:. */
function validRedirectUri(u) {
  try {
    const url = new URL(u);
    if (url.hash) return false;
    if (url.protocol === 'https:') return true;
    if (url.protocol === 'http:') return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
    return !['javascript:', 'data:', 'file:', 'blob:', 'vbscript:', 'about:'].includes(url.protocol) && /^[a-z][a-z0-9+.-]*:$/.test(url.protocol);
  } catch { return false; }
}

async function register(store, body) {
  const uris = body && body.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || uris.length > 10 || !uris.every((u) => typeof u === 'string' && validRedirectUri(u))) {
    return oauthError('invalid_redirect_uri', 'redirect_uris must be 1-10 valid https, loopback-http or native-app URIs.');
  }
  const method = body.token_endpoint_auth_method || 'none';
  if (!['none', 'client_secret_post', 'client_secret_basic'].includes(method)) return oauthError('invalid_client_metadata', 'Unsupported token_endpoint_auth_method.');
  const client = {
    client_id: rand(18),
    client_name: String(body.client_name || 'MCP client').slice(0, 80),
    redirect_uris: uris,
    token_endpoint_auth_method: method,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    created: Date.now(),
  };
  let secret;
  if (method !== 'none') { secret = rand(32); client.secret_hash = sha256(secret); }
  await store.set(kClient(client.client_id), client, 60 * 60 * 24 * 90);
  const out = { client_id: client.client_id, client_id_issued_at: Math.floor(client.created / 1000), client_name: client.client_name, redirect_uris: uris, token_endpoint_auth_method: method, grant_types: client.grant_types, response_types: client.response_types };
  if (secret) { out.client_secret = secret; out.client_secret_expires_at = 0; }
  return { status: 201, body: out };
}

/** Editor side: mint a one-time pairing code (9 digits) bound to the session. */
async function createPairCode(store, sessionId) {
  const n = require('crypto').randomInt(0, 1e9).toString().padStart(9, '0');
  await store.set(kPair(n), sessionId, PAIRCODE_TTL_S);
  return { code: `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}`, expiresInSeconds: PAIRCODE_TTL_S };
}

const esc = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/** Validates authorize params. Returns {error} (render page, never redirect) or {client, params}. */
async function validateAuthorize(store, req, q) {
  const client = q.client_id ? await store.get(kClient(String(q.client_id))) : null;
  if (!client) return { error: 'Unknown client_id. The client must register first.' };
  if (!q.redirect_uri || !client.redirect_uris.includes(String(q.redirect_uri))) return { error: 'redirect_uri does not match the registered value.' };
  const fail = (code, d) => ({ redirectError: { code, description: d }, client, redirect_uri: String(q.redirect_uri), state: q.state });
  if (q.response_type !== 'code') return fail('unsupported_response_type', 'Only response_type=code is supported.');
  if (!q.code_challenge || q.code_challenge_method !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(String(q.code_challenge))) return fail('invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  if (q.resource && String(q.resource).replace(/\/+$/, '') !== resourceUrl(req)) return fail('invalid_target', 'resource must be the MCP endpoint of this server.');
  return { client, params: { client_id: client.client_id, redirect_uri: String(q.redirect_uri), state: q.state ? String(q.state) : '', code_challenge: String(q.code_challenge), resource: resourceUrl(req), scope: q.scope ? String(q.scope) : '' } };
}

function authorizePage(client, params, { error } = {}) {
  let host = ''; try { host = new URL(params.redirect_uri).host || new URL(params.redirect_uri).protocol; } catch { /* ignore */ }
  const wanted = new Set(String(params.scope || '').split(/\s+/).filter(Boolean));
  const checked = (k) => (k === 'delete' ? false : wanted.size ? wanted.has(k) : true);
  const hidden = Object.entries(params).map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`).join('');
  const labels = { read: 'Inspect scene and take screenshots', create: 'Create objects', modify: 'Modify, animate, undo', delete: 'Delete objects', export: 'Export files' };
  const boxes = PERM_KEYS.map((k) => `<label><input type="checkbox" name="perm_${k}" ${checked(k) ? 'checked' : ''}> ${esc(labels[k])}</label>`).join('');
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Authorize - Mesh Editor</title>
<style>body{font:16px/1.45 system-ui,sans-serif;margin:0;background:#0d1117;color:#e6edf3}main{max-width:440px;margin:0 auto;padding:20px}h1{font-size:20px}label{display:block;margin:8px 0;min-height:32px}input[type=text]{width:100%;box-sizing:border-box;font-size:22px;letter-spacing:2px;padding:10px;background:#161b22;color:#e6edf3;border:1px solid #30363d;border-radius:6px}button{font-size:16px;padding:12px 16px;border-radius:6px;border:0;margin:8px 8px 0 0;min-height:44px}.ok{background:#238636;color:#fff}.no{background:#30363d;color:#e6edf3}.err{background:#8e1519;padding:8px;border-radius:6px}.mut{color:#8b949e;font-size:13px}</style></head><body><main>
<h1>Allow "${esc(client.client_name)}" to control Mesh Editor?</h1>
<p class="mut">After approval you will be sent to <b>${esc(host)}</b>. Only continue if you started this connection.</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/api/oauth/authorize">${hidden}
<label for="pc">Pairing code from Mesh Editor (Tools &gt; Connect Claude &gt; Pairing code)</label>
<input id="pc" name="pair_code" type="text" inputmode="numeric" autocomplete="off" placeholder="123-456-789" required>
<p><b>Permissions for this client</b></p>${boxes}
<button class="ok" type="submit" name="decision" value="approve">Approve</button><button class="no" type="submit" name="decision" value="deny" formnovalidate>Deny</button>
</form></main></body></html>`;
}

function withParams(uri, params) {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, v);
  return u.toString();
}

/** POST /authorize. Returns {redirect} or {page, status}. */
async function approve(store, req, f, ip) {
  const v = await validateAuthorize(store, req, { ...f, response_type: 'code', code_challenge_method: 'S256' });
  if (v.error) return { page: `<p>${esc(v.error)}</p>`, status: 400 };
  const iss = origin(req);
  if (v.redirectError) return { redirect: withParams(v.redirect_uri, { error: v.redirectError.code, error_description: v.redirectError.description, state: v.state, iss }) };
  const { client, params } = v;
  if (f.decision !== 'approve') return { redirect: withParams(params.redirect_uri, { error: 'access_denied', state: params.state, iss }) };

  const rlKey = `me:rl:pc:${ip}:${Math.floor(Date.now() / 60000)}`;
  const hits = ((await store.get(rlKey)) || 0) + 1;
  await store.set(rlKey, hits, 120);
  if (hits > 10) return { page: authorizePage(client, params, { error: 'Too many attempts. Wait a minute and try again.' }), status: 429 };

  const digits = String(f.pair_code || '').replace(/\D/g, '');
  const sessionId = digits.length === 9 ? await store.get(kPair(digits)) : null;
  const session = sessionId ? await core.loadSession(store, sessionId) : null;
  if (!session) return { page: authorizePage(client, params, { error: 'Invalid or expired pairing code. Generate a new one in Mesh Editor.' }), status: 400 };
  await store.del(kPair(digits));

  const permissions = {};
  for (const k of PERM_KEYS) permissions[k] = f[`perm_${k}`] === 'on' || f[`perm_${k}`] === true;
  const code = rand(32);
  await store.set(kCode(sha256(code)), { clientId: client.client_id, redirectUri: params.redirect_uri, challenge: params.code_challenge, sessionId: session.id, permissions, resource: params.resource }, CODE_TTL_S);
  return { redirect: withParams(params.redirect_uri, { code, state: params.state, iss }) };
}

function clientAuth(req, body, client) {
  if (client.token_endpoint_auth_method === 'none') return true;
  let secret = body.client_secret;
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  if (basic) { const [, s] = Buffer.from(basic[1], 'base64').toString().split(/:(.*)/s); secret = decodeURIComponent(s || ''); }
  return !!secret && safeEq(sha256(secret), client.secret_hash || '');
}

async function issueTokens(store, grant, clientId) {
  const at = rand(32); const rt = rand(32);
  await store.set(kAccess(sha256(at)), { grantId: grant.id }, ACCESS_TTL_S);
  await store.set(kRefresh(sha256(rt)), { grantId: grant.id, clientId }, REFRESH_TTL_S);
  return { access_token: at, token_type: 'Bearer', expires_in: ACCESS_TTL_S, refresh_token: rt, scope: PERM_KEYS.filter((k) => grant.permissions[k]).join(' ') };
}

async function token(store, req, body) {
  const client = body.client_id ? await store.get(kClient(String(body.client_id))) : null;
  const basic = /^Basic\s+(.+)$/i.exec(req.headers.authorization || '');
  const effective = client || (basic ? await store.get(kClient(decodeURIComponent(Buffer.from(basic[1], 'base64').toString().split(':')[0]))) : null);
  if (!effective) return oauthError('invalid_client', 'Unknown client.', 401);
  if (!clientAuth(req, body, effective)) return oauthError('invalid_client', 'Client authentication failed.', 401);

  if (body.grant_type === 'authorization_code') {
    const h = sha256(String(body.code || ''));
    const rec = await store.get(kCode(h));
    if (rec) await store.del(kCode(h)); // single use
    if (!rec || rec.clientId !== effective.client_id) return oauthError('invalid_grant', 'Invalid or expired authorization code.');
    if (String(body.redirect_uri || '') !== rec.redirectUri) return oauthError('invalid_grant', 'redirect_uri mismatch.');
    const verifier = String(body.code_verifier || '');
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier)) return oauthError('invalid_grant', 'code_verifier is required (PKCE).');
    const calc = require('crypto').createHash('sha256').update(verifier).digest('base64url');
    if (!safeEq(calc, rec.challenge)) return oauthError('invalid_grant', 'PKCE verification failed.');
    if (body.resource && String(body.resource).replace(/\/+$/, '') !== rec.resource) return oauthError('invalid_target', 'resource mismatch.');
    const session = await core.loadSession(store, rec.sessionId);
    if (!session) return oauthError('invalid_grant', 'The editor session has expired. Pair again.');
    const grant = { id: rand(12), sessionId: rec.sessionId, clientId: effective.client_id, clientName: effective.client_name, permissions: rec.permissions, createdAt: Date.now(), lastUsed: 0, revoked: false };
    await store.set(kGrant(grant.id), grant, REFRESH_TTL_S);
    const list = (await store.get(kGrantList(rec.sessionId))) || [];
    list.push(grant.id);
    await store.set(kGrantList(rec.sessionId), list.slice(-50), REFRESH_TTL_S);
    return { status: 200, body: await issueTokens(store, grant, effective.client_id) };
  }

  if (body.grant_type === 'refresh_token') {
    const h = sha256(String(body.refresh_token || ''));
    const rec = await store.get(kRefresh(h));
    if (!rec || rec.clientId !== effective.client_id) return oauthError('invalid_grant', 'Invalid refresh token.');
    await store.del(kRefresh(h)); // rotation
    const grant = await store.get(kGrant(rec.grantId));
    if (!grant || grant.revoked || !(await core.loadSession(store, grant.sessionId))) return oauthError('invalid_grant', 'Access was revoked or the editor session expired.');
    return { status: 200, body: await issueTokens(store, grant, effective.client_id) };
  }
  return oauthError('unsupported_grant_type', 'Supported: authorization_code, refresh_token.');
}

async function revoke(store, body) {
  const h = sha256(String(body.token || ''));
  const at = await store.get(kAccess(h)); const rt = await store.get(kRefresh(h));
  const gid = (at && at.grantId) || (rt && rt.grantId);
  if (gid) { const g = await store.get(kGrant(gid)); if (g) { g.revoked = true; await store.set(kGrant(gid), g, 3600); } }
  await store.del(kAccess(h)); await store.del(kRefresh(h));
  return { status: 200, body: {} };
}

/** MCP side: resolve an OAuth access token into { session, actor } or null. */
async function authBearer(store, tokenStr) {
  if (!tokenStr) return null;
  const rec = await store.get(kAccess(sha256(tokenStr)));
  if (!rec) return null;
  const grant = await store.get(kGrant(rec.grantId));
  if (!grant || grant.revoked) return null;
  const session = await core.loadSession(store, grant.sessionId);
  if (!session) return null;
  if (Date.now() - (grant.lastUsed || 0) > 30000) { grant.lastUsed = Date.now(); await store.set(kGrant(grant.id), grant, REFRESH_TTL_S); }
  return { session, actor: { clientId: grant.clientId + ':' + grant.id, name: grant.clientName, permissions: grant.permissions, grantId: grant.id } };
}

/** Editor side: list / modify the clients connected to a session. */
async function listGrants(store, sessionId) {
  const ids = (await store.get(kGrantList(sessionId))) || [];
  const out = [];
  for (const id of ids) { const g = await store.get(kGrant(id)); if (g && !g.revoked) out.push({ id: g.id, name: g.clientName, permissions: g.permissions, createdAt: g.createdAt, lastUsed: g.lastUsed }); }
  return out;
}
async function updateGrant(store, sessionId, grantId, { permissions, revoke: rv }) {
  const g = await store.get(kGrant(grantId));
  if (!g || g.sessionId !== sessionId) return false;
  if (rv) g.revoked = true;
  if (permissions) for (const k of PERM_KEYS) if (typeof permissions[k] === 'boolean') g.permissions[k] = permissions[k];
  await store.set(kGrant(grantId), g, rv ? 3600 : REFRESH_TTL_S);
  return true;
}

module.exports = { origin, resourceUrl, resourceMetadata, asMetadata, register, createPairCode, validateAuthorize, authorizePage, approve, token, revoke, authBearer, listGrants, updateGrant, validRedirectUri, PERM_KEYS };
