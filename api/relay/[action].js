'use strict';
const core = require('../../lib/relay-core');
const oauth = require('../../lib/oauth');

const json = (res, code, body) => { res.statusCode = code; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(body)); };
const readBody = async (req) => {
  if (req.body && typeof req.body === 'object') return req.body;
  let raw = ''; for await (const c of req) { raw += c; if (raw.length > 8e6) throw new Error('Body too large'); }
  return raw ? JSON.parse(raw) : {};
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function handler(req, res) {
  const action = req.query && req.query.action;
  let store;
  try { store = core.getStore(); } catch (e) { return json(res, 503, { error: e.message }); }
  try {
    const body = req.method === 'POST' ? await readBody(req) : {};

    if (action === 'session' && req.method === 'POST') {
      const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
      const rlKey = `me:rl:${ip}:${Math.floor(Date.now() / 60000)}`;
      const hits = ((await store.get(rlKey)) || 0) + 1;
      await store.set(rlKey, hits, 120);
      if (hits > 10) return json(res, 429, { error: 'too_many_pairing_attempts' });
      const origin = `https://${req.headers['x-forwarded-host'] || req.headers.host}`;
      const { session, mcpToken, editorKey } = await core.createSession(store, { title: body.title });
      return json(res, 200, { sessionId: session.id, editorKey, mcpUrl: `${origin}/api/mcp/${mcpToken}`, permissions: session.permissions, expiresInSeconds: core.SESSION_TTL_S });
    }

    const sessionId = req.headers['x-session-id'] || (req.query && req.query.sessionId);
    const key = (/^Bearer\s+(.+)$/i.exec(req.headers.authorization || '') || [])[1];
    const session = await core.authEditor(store, sessionId, key);
    if (!session) return json(res, 401, { error: 'invalid_or_expired_session' });

    const touch = async (patch) => { const s = (await core.loadSession(store, session.id)) || session; Object.assign(s, patch, { lastSeen: Date.now() }); await core.saveSession(store, s); return s; };

    if (action === 'register' && req.method === 'POST') {
      const tools = (Array.isArray(body.tools) ? body.tools : []).slice(0, 200).map((t) => ({ name: String(t.name).slice(0, 80), description: String(t.description || '').slice(0, 600), inputSchema: t.inputSchema || { type: 'object' } }));
      const s = await touch({ tools, title: String(body.title || session.title).slice(0, 80) });
      return json(res, 200, { ok: true, permissions: s.permissions, stopped: s.stopped });
    }

    if (action === 'poll' && req.method === 'GET') {
      const waitMs = Math.min(Number((req.query && req.query.wait) || 20), 25) * 1000;
      const deadline = Date.now() + waitMs;
      const rev = Number((req.query && req.query.rev));
      let s = await touch(Number.isFinite(rev) ? { sceneRevision: rev } : {});
      for (;;) {
        const cmds = await core.claimCommands(store, session);
        if (cmds.length || Date.now() >= deadline) {
          s = (await core.loadSession(store, session.id)) || s;
          return json(res, 200, { commands: cmds, permissions: s.permissions, stopped: s.stopped });
        }
        await sleep(400);
      }
    }

    if (action === 'result' && req.method === 'POST') {
      return json(res, 200, await core.submitResult(store, session, body));
    }

    if (action === 'control' && req.method === 'POST') {
      const s = (await core.loadSession(store, session.id)) || session;
      if (typeof body.stopped === 'boolean') s.stopped = body.stopped;
      if (body.permissions && typeof body.permissions === 'object') {
        for (const k of Object.keys(core.DEFAULT_PERMISSIONS)) if (typeof body.permissions[k] === 'boolean') s.permissions[k] = body.permissions[k];
      }
      await core.saveSession(store, s);
      return json(res, 200, { ok: true, permissions: s.permissions, stopped: s.stopped });
    }

    if (action === 'paircode' && req.method === 'POST') {
      await touch({});
      return json(res, 200, await oauth.createPairCode(store, session.id));
    }

    if (action === 'clients' && req.method === 'GET') {
      return json(res, 200, { clients: await oauth.listGrants(store, session.id), lease: await core.readLease(store, session.id) });
    }

    if (action === 'client-control' && req.method === 'POST') {
      const ok = await oauth.updateGrant(store, session.id, String(body.id || ''), { permissions: body.permissions, revoke: body.revoke === true });
      return json(res, ok ? 200 : 404, { ok });
    }

    if (action === 'log' && req.method === 'GET') {
      return json(res, 200, { log: await core.readLog(store, session.id) });
    }

    if (action === 'disconnect' && req.method === 'POST') {
      await store.del(`me:t:${session.mcpTokenHash}`);
      await store.del(`me:s:${session.id}`);
      return json(res, 200, { ok: true });
    }

    return json(res, 404, { error: 'unknown_action' });
  } catch (e) {
    return json(res, 500, { error: e && e.message ? e.message : 'internal_error' });
  }
}
module.exports = handler;
module.exports.config = { maxDuration: 60 };
