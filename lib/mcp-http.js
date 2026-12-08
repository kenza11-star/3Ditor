'use strict';
const { StreamableHTTPServerTransport } = require('@modelcontextprotocol/sdk/server/streamableHttp.js');
const core = require('./relay-core');
const oauth = require('./oauth');
const { buildServer } = require('./mcp-server');

const send = (res, status, body, extra = {}) => {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(extra)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
};
const rpcError = (code, message) => ({ jsonrpc: '2.0', error: { code, message }, id: null });

/**
 * Shared MCP endpoint logic.
 *  - OAuth 2.1 bearer access token (standard clients) -> per-client permissions.
 *  - Secret URL path token (legacy fallback for clients that cannot do OAuth) -> full session permissions.
 */
async function handleMcp(req, res, pathToken) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'WWW-Authenticate, Mcp-Session-Id');
  if (req.method === 'OPTIONS') { res.statusCode = 204; return res.end(); }

  const challenge = (err) => `Bearer resource_metadata="${oauth.origin(req)}/.well-known/oauth-protected-resource/api/mcp"${err ? `, error="invalid_token", error_description="${err}"` : ''}`;
  const bearer = (/^Bearer\s+(.+)$/i.exec(req.headers.authorization || '') || [])[1];
  let store;
  let ctx = null;
  try {
    store = core.getStore();
    if (bearer) {
      ctx = await oauth.authBearer(store, bearer);
      if (!ctx) { const s = await core.authMcp(store, bearer); if (s) ctx = { session: s, actor: core.URL_ACTOR }; }
    }
    if (!ctx && pathToken) { const s = await core.authMcp(store, pathToken); if (s) ctx = { session: s, actor: core.URL_ACTOR }; }
  } catch (e) {
    return send(res, 503, rpcError(-32000, e.message));
  }
  if (!ctx) {
    const had = Boolean(bearer || pathToken);
    return send(res, 401, rpcError(-32001, had ? 'Invalid, revoked or expired credentials. Reconnect the client and pair the editor again.' : 'Authentication required.'), { 'WWW-Authenticate': challenge(had ? 'invalid or expired token' : '') });
  }
  if (req.method !== 'POST') return send(res, 405, rpcError(-32000, 'Method not allowed (stateless server).'), { Allow: 'POST, OPTIONS' });

  const server = buildServer(store, ctx.session, ctx.actor);
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  res.on('close', () => { transport.close(); server.close(); });
  await server.connect(transport);
  await transport.handleRequest(req, res, req.body);
}
module.exports = { handleMcp };
