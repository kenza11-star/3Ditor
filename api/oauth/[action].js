'use strict';
const core = require('../../lib/relay-core');
const oauth = require('../../lib/oauth');

const cors = (res) => { res.setHeader('Access-Control-Allow-Origin', '*'); res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Protocol-Version'); res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS'); };
const json = (res, status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('Pragma', 'no-cache'); res.end(JSON.stringify(body)); };
const html = (res, status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Frame-Options', 'DENY'); res.setHeader('Content-Security-Policy', "frame-ancestors 'none'; default-src 'none'; style-src 'unsafe-inline'"); res.end(body); };

async function readForm(req) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) return req.body;
  let raw = typeof req.body === 'string' ? req.body : '';
  if (!raw) { for await (const c of req) { raw += c; if (raw.length > 1e5) throw new Error('Body too large'); } }
  if (!raw) return {};
  if (/json/.test(req.headers['content-type'] || '')) return JSON.parse(raw);
  return Object.fromEntries(new URLSearchParams(raw));
}

async function handler(req, res) {
  cors(res);
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }
  const action = req.query && req.query.action;
  try {
    if (action === 'resource-metadata') return json(res, 200, oauth.resourceMetadata(req));
    if (action === 'as-metadata') return json(res, 200, oauth.asMetadata(req));
    const store = core.getStore();
    const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();

    if (action === 'register' && req.method === 'POST') {
      const k = `me:rl:reg:${ip}:${Math.floor(Date.now() / 60000)}`;
      const n = ((await store.get(k)) || 0) + 1; await store.set(k, n, 120);
      if (n > 20) return json(res, 429, { error: 'temporarily_unavailable', error_description: 'Too many registrations.' });
      const r = await oauth.register(store, await readForm(req)); return json(res, r.status, r.body);
    }
    if (action === 'authorize' && req.method === 'GET') {
      const v = await oauth.validateAuthorize(store, req, req.query || {});
      if (v.error) return html(res, 400, `<p>${v.error.replace(/[<>&]/g, '')}</p>`);
      if (v.redirectError) { const u = new URL(v.redirect_uri); u.searchParams.set('error', v.redirectError.code); u.searchParams.set('error_description', v.redirectError.description); if (v.state) u.searchParams.set('state', v.state); u.searchParams.set('iss', oauth.origin(req)); res.statusCode = 302; res.setHeader('Location', u.toString()); return res.end(); }
      return html(res, 200, oauth.authorizePage(v.client, v.params));
    }
    if (action === 'authorize' && req.method === 'POST') {
      const r = await oauth.approve(store, req, await readForm(req), ip);
      if (r.redirect) { res.statusCode = 303; res.setHeader('Location', r.redirect); res.setHeader('Cache-Control', 'no-store'); return res.end(); }
      return html(res, r.status || 400, r.page);
    }
    if (action === 'token' && req.method === 'POST') { const r = await oauth.token(store, req, await readForm(req)); return json(res, r.status, r.body); }
    if (action === 'revoke' && req.method === 'POST') { const r = await oauth.revoke(store, await readForm(req)); return json(res, r.status, r.body); }
    return json(res, 404, { error: 'not_found' });
  } catch (e) {
    return json(res, 500, { error: 'server_error', error_description: e && e.message ? e.message : 'internal error' });
  }
}
module.exports = handler;
module.exports.config = { maxDuration: 30 };
