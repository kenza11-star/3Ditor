'use strict';
/** Maps URLs to the same handlers Vercel uses. For local dev, tests and the E2E script. */
const mcpToken = require('../api/mcp/[token].js');
const mcpIndex = require('../api/mcp/index.js');
const oauth = require('../api/oauth/[action].js');
const relay = require('../api/relay/[action].js');

async function route(req, res) {
  const u = new URL(req.url, 'http://x');
  const parts = u.pathname.split('/').filter(Boolean);
  req.query = Object.fromEntries(u.searchParams);
  const ct = req.headers['content-type'] || '';
  let raw = ''; for await (const c of req) raw += c;
  if (/json/.test(ct) && raw) req.body = JSON.parse(raw); else if (raw && /urlencoded/.test(ct)) req.body = Object.fromEntries(new URLSearchParams(raw)); else req.body = raw ? JSON.parse(raw) : undefined;
  const p = u.pathname;
  if (p.startsWith('/.well-known/oauth-protected-resource')) { req.query.action = 'resource-metadata'; return oauth(req, res); }
  if (p.startsWith('/.well-known/oauth-authorization-server') || p === '/.well-known/openid-configuration') { req.query.action = 'as-metadata'; return oauth(req, res); }
  if (parts[0] === 'api' && parts[1] === 'mcp') { if (parts[2]) { req.query.token = parts[2]; return mcpToken(req, res); } return mcpIndex(req, res); }
  if (parts[0] === 'api' && parts[1] === 'oauth') { req.query.action = parts[2]; return oauth(req, res); }
  if (parts[0] === 'api' && parts[1] === 'relay') { req.query.action = parts[2]; return relay(req, res); }
  return false;
}
module.exports = { route };
