'use strict';
/**
 * Mesh Editor Remote MCP relay core.
 * Storage-agnostic (Upstash Redis REST in production, in-memory for tests/dev).
 * Security model:
 *  - mcpToken : capability secret embedded in the connector URL (Claude side). Only its hash is stored.
 *  - editorKey: secret held by the paired browser (editor side). Only its hash is stored.
 *  - Claude can never call editor endpoints and the editor can never call MCP tools.
 */
const crypto = require('crypto');

const SESSION_TTL_S = 60 * 60 * 6;      // sessions expire after 6h of inactivity
const ONLINE_WINDOW_MS = 25000;         // editor counts as online only if it polled within this window
const COMMAND_TTL_S = 300;
const DEFAULT_TIMEOUT_MS = 45000;

const DEFAULT_PERMISSIONS = { read: true, create: true, modify: true, delete: false, export: true };

const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
const safeEq = (a, b) => {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
};

class MemoryStore {
  constructor() { this.kv = new Map(); this.lists = new Map(); }
  async get(k) { const e = this.kv.get(k); if (!e) return null; if (e.exp && e.exp < Date.now()) { this.kv.delete(k); return null; } return e.v; }
  async set(k, v, ttlS) { this.kv.set(k, { v, exp: ttlS ? Date.now() + ttlS * 1000 : 0 }); }
  async del(k) { this.kv.delete(k); }
  async setnx(k, v, ttlS) { if ((await this.get(k)) !== null) return false; await this.set(k, v, ttlS); return true; }
  async rpush(k, v, ttlS) { const l = this.lists.get(k) || []; l.push(v); this.lists.set(k, l); }
  async lpop(k) { const l = this.lists.get(k) || []; return l.length ? l.shift() : null; }
}

class UpstashStore {
  constructor(url, token) { this.url = url.replace(/\/+$/, ''); this.token = token; }
  async cmd(args) {
    const res = await fetch(this.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(args),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || j.error) throw new Error(`Store error: ${j.error || res.status}`);
    return j.result;
  }
  async get(k) { const r = await this.cmd(['GET', k]); return r == null ? null : JSON.parse(r); }
  async set(k, v, ttlS) { await this.cmd(ttlS ? ['SET', k, JSON.stringify(v), 'EX', String(ttlS)] : ['SET', k, JSON.stringify(v)]); }
  async del(k) { await this.cmd(['DEL', k]); }
  async setnx(k, v, ttlS) { return (await this.cmd(['SET', k, JSON.stringify(v), 'NX', 'EX', String(ttlS || 60)])) === 'OK'; }
  async rpush(k, v, ttlS) { await this.cmd(['RPUSH', k, JSON.stringify(v)]); if (ttlS) await this.cmd(['EXPIRE', k, String(ttlS)]); }
  async lpop(k) { const r = await this.cmd(['LPOP', k]); return r == null ? null : JSON.parse(r); }
}

let defaultStore = null;
function getStore() {
  if (defaultStore) return defaultStore;
  const url = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (url && token) defaultStore = new UpstashStore(url, token);
  else if (process.env.MESHEDITOR_ALLOW_MEMORY_STORE === '1') defaultStore = new MemoryStore();
  else throw new Error('No durable store configured. Set UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.');
  return defaultStore;
}
function setStore(s) { defaultStore = s; }

const kSession = (id) => `me:s:${id}`;
const kByToken = (h) => `me:t:${h}`;
const kQueue = (id) => `me:q:${id}`;
const kCmd = (id, cid) => `me:c:${id}:${cid}`;
const kLog = (id) => `me:l:${id}`;

async function createSession(store, meta = {}) {
  const id = rand(9);
  const mcpToken = rand(24);
  const editorKey = rand(24);
  const session = {
    id, createdAt: Date.now(), lastSeen: 0, stopped: false,
    mcpTokenHash: sha256(mcpToken), editorKeyHash: sha256(editorKey),
    permissions: { ...DEFAULT_PERMISSIONS }, tools: [], title: String(meta.title || 'Mesh Editor').slice(0, 80),
    editorSeq: 0,
  };
  await store.set(kSession(id), session, SESSION_TTL_S);
  await store.set(kByToken(session.mcpTokenHash), id, SESSION_TTL_S);
  return { session, mcpToken, editorKey };
}

async function loadSession(store, id) {
  if (!id) return null;
  return store.get(kSession(String(id)));
}
async function saveSession(store, s) {
  await store.set(kSession(s.id), s, SESSION_TTL_S);
  await store.set(kByToken(s.mcpTokenHash), s.id, SESSION_TTL_S);
}

async function authEditor(store, sessionId, key) {
  const s = await loadSession(store, sessionId);
  if (!s || !key || !safeEq(sha256(key), s.editorKeyHash)) return null;
  return s;
}
async function authMcp(store, token) {
  if (!token) return null;
  const id = await store.get(kByToken(sha256(token)));
  if (!id) return null;
  const s = await loadSession(store, id);
  if (!s || !safeEq(sha256(token), s.mcpTokenHash)) return null;
  return s;
}

const isOnline = (s) => Boolean(s && s.lastSeen && Date.now() - s.lastSeen < ONLINE_WINDOW_MS);

async function appendLog(store, sessionId, entry) {
  const key = kLog(sessionId);
  const list = (await store.get(key)) || [];
  list.push({ t: Date.now(), ...entry });
  await store.set(key, list.slice(-60), SESSION_TTL_S);
}
async function readLog(store, sessionId) { return (await store.get(kLog(sessionId))) || []; }

/** Which permission class a tool belongs to. Unknown tools are treated as "modify". */
function classifyTool(name) {
  const n = String(name || '');
  if (/^(mesheditor_)?(get_|list_|inspect|capture_|scene_info|status)/.test(n) || /screenshot|get_scene_info|list_tools/.test(n)) return 'read';
  if (/delete|remove|clear/.test(n)) return 'delete';
  if (/export/.test(n)) return 'export';
  if (/create|spawn|add_/.test(n)) return 'create';
  return 'modify';
}

const LEASE_S = 15;
const URL_ACTOR = { clientId: 'url-key', name: 'Connector URL', permissions: { ...DEFAULT_PERMISSIONS, delete: true } };

class ConflictError extends Error { constructor(m) { super(m); this.code = 'CONFLICT'; } }

/** Single-writer lease: one client edits at a time; others get a clear CONFLICT error instead of interleaving. */
async function acquireLease(store, sessionId, actor) {
  const key = `me:lease:${sessionId}`;
  const mine = { clientId: actor.clientId, name: actor.name, at: Date.now() };
  if (await store.setnx(key, mine, LEASE_S)) return;
  const cur = await store.get(key);
  if (!cur || cur.clientId === actor.clientId) { await store.set(key, mine, LEASE_S); return; }
  const left = Math.max(1, Math.ceil(LEASE_S - (Date.now() - cur.at) / 1000));
  throw new ConflictError(`CONFLICT: client "${cur.name}" is currently editing this scene. Retry in about ${left}s, or ask the user to revoke that client in Connect Claude.`);
}
async function readLease(store, sessionId) {
  const cur = await store.get(`me:lease:${sessionId}`);
  return cur && Date.now() - cur.at < LEASE_S * 1000 ? cur : null;
}

/**
 * Enqueue a command for the editor and wait for its real result.
 * Throws with a clear message on offline editor, stop, permission denial, conflict, or timeout.
 * actor = { clientId, name, permissions }: per-client permissions are intersected with the session permissions.
 */
async function dispatch(store, session, { command, args, kind, timeoutMs = DEFAULT_TIMEOUT_MS, actor, idempotencyKey, expectedRevision }) {
  actor = actor || URL_ACTOR;
  const fresh = await loadSession(store, session.id);
  if (!fresh) throw new Error('Session expired. Re-pair the editor and reconnect the client.');
  if (fresh.stopped && kind !== 'read') throw new Error('Emergency stop is active in the editor. Editing commands are blocked until the user resumes.');
  if (kind && fresh.permissions && fresh.permissions[kind] === false) throw new Error(`Permission "${kind}" is disabled by the user in Connect Claude.`);
  if (kind && actor.permissions && actor.permissions[kind] === false) throw new Error(`Permission "${kind}" is not granted to client "${actor.name}".`);
  if (!isOnline(fresh)) throw new Error('Editor is offline (no heartbeat). Open Mesh Editor and keep the tab in the foreground.');

  let idemKey = null;
  if (idempotencyKey) {
    idemKey = `me:idem:${fresh.id}:${actor.clientId}:${String(idempotencyKey).slice(0, 80)}`;
    const prior = await store.get(idemKey);
    if (prior && prior.status === 'done') return { ...prior.result, deduplicated: true };
    if (prior && prior.status === 'pending') throw new ConflictError('CONFLICT: a command with this requestId is still running.');
    if (!(await store.setnx(idemKey, { status: 'pending' }, 600))) throw new ConflictError('CONFLICT: a command with this requestId is still running.');
  }
  try {
    if (kind !== 'read') {
      if (expectedRevision !== undefined && expectedRevision !== null && Number(expectedRevision) !== Number(fresh.sceneRevision || 0)) {
        throw new ConflictError(`CONFLICT: scene changed (expected revision ${expectedRevision}, current ${fresh.sceneRevision || 0}). Call mesheditor_get_scene_info and retry.`);
      }
      await acquireLease(store, fresh.id, actor);
    }
    const cid = rand(9);
    const cmd = { id: cid, command, args: args || {}, kind: kind || 'modify', status: 'pending', createdAt: Date.now(), by: actor.name };
    await store.set(kCmd(fresh.id, cid), cmd, COMMAND_TTL_S);
    await store.rpush(kQueue(fresh.id), cid, COMMAND_TTL_S);
    await appendLog(store, fresh.id, { cmd: command, tool: args && args.toolName, status: 'queued', id: cid, by: actor.name });

    const deadline = Date.now() + timeoutMs;
    let wait = 120;
    while (Date.now() < deadline) {
      const c = await store.get(kCmd(fresh.id, cid));
      if (c && (c.status === 'done' || c.status === 'error')) {
        if (c.status === 'error') throw new Error(c.error || 'Editor reported an error.');
        const res = c.result && typeof c.result === 'object' && !Array.isArray(c.result) ? { ...c.result, sceneRevision: c.revision } : c.result;
        if (idemKey) await store.set(idemKey, { status: 'done', result: res }, 600);
        return res;
      }
      await new Promise((r) => setTimeout(r, wait));
      wait = Math.min(wait * 1.4, 600);
    }
    await store.set(kCmd(fresh.id, cid), { ...cmd, status: 'expired' }, 30);
    await appendLog(store, fresh.id, { cmd: command, status: 'timeout', id: cid, by: actor.name });
    throw new Error(`Timed out after ${timeoutMs}ms waiting for the editor. The command was cancelled.`);
  } catch (e) {
    if (idemKey) await store.del(idemKey);
    throw e;
  }
}

/** Editor side: claim queued commands (each id is delivered once). */
async function claimCommands(store, session, max = 4) {
  const out = [];
  for (let i = 0; i < max; i++) {
    const cid = await store.lpop(kQueue(session.id));
    if (!cid) break;
    const c = await store.get(kCmd(session.id, cid));
    if (!c || c.status !== 'pending') continue;
    c.status = 'running';
    await store.set(kCmd(session.id, cid), c, COMMAND_TTL_S);
    out.push({ id: c.id, command: c.command, args: c.args, kind: c.kind });
  }
  return out;
}

async function submitResult(store, session, { id, ok, result, error, revision }) {
  const c = await store.get(kCmd(session.id, String(id)));
  if (!c) return { accepted: false, reason: 'unknown_or_expired' };
  if (c.status === 'done' || c.status === 'error') return { accepted: false, reason: 'duplicate' };
  c.status = ok ? 'done' : 'error';
  c.result = ok ? result : undefined;
  c.error = ok ? undefined : String(error || 'error').slice(0, 2000);
  if (typeof revision === 'number') {
    c.revision = revision;
    const s2 = await loadSession(store, session.id);
    if (s2) { s2.sceneRevision = revision; await saveSession(store, s2); }
  }
  await store.set(kCmd(session.id, String(id)), c, 120);
  await appendLog(store, session.id, { cmd: c.command, tool: c.args && c.args.toolName, status: ok ? 'done' : 'error', id: c.id, error: c.error });
  return { accepted: true };
}

module.exports = {
  MemoryStore, UpstashStore, getStore, setStore, createSession, loadSession, saveSession,
  authEditor, authMcp, isOnline, dispatch, claimCommands, submitResult, appendLog, readLog,
  classifyTool, DEFAULT_PERMISSIONS, URL_ACTOR, ConflictError, readLease, sha256, rand, safeEq, kSession, ONLINE_WINDOW_MS, DEFAULT_TIMEOUT_MS, SESSION_TTL_S,
};
