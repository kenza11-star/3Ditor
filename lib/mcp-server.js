'use strict';
const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const core = require('./relay-core');

// Tools that must never be reachable remotely (arbitrary code execution / external passthrough).
const REMOTE_DENYLIST = new Set(['modeler_execute_babylon_code', 'modeler_babylon_mcp']);
const MAX_BATCH = 25;

const text = (v) => ({ content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 2) }] });
const fail = (e) => ({ isError: true, content: [{ type: 'text', text: e && e.message ? e.message : String(e) }] });

function buildServer(store, session, actor) {
  actor = actor || core.URL_ACTOR;
  const server = new McpServer({ name: 'mesheditor', version: '2.0.0' });
  const run = (command, args, kind, timeoutMs, extra) => core.dispatch(store, session, { command, args, kind, timeoutMs, actor, ...(extra || {}) });
  const RO = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
  const WR = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
  const concurrency = { requestId: z.string().max(80).optional().describe('Idempotency key: repeating the same requestId returns the first result instead of running again.'), expectedRevision: z.number().int().optional().describe('sceneRevision from your last result; the call fails with CONFLICT if the scene changed since.') };

  const guardTool = (name) => {
    if (REMOTE_DENYLIST.has(name)) throw new Error(`Tool "${name}" is disabled for remote connections.`);
  };

  server.registerTool('mesheditor_status', {
    title: 'Connection status', annotations: RO,
    description: 'Verified connection status: whether the paired editor is online (heartbeat), permissions, emergency-stop state.',
    inputSchema: {},
  }, async () => {
    try {
      const s = (await core.loadSession(store, session.id)) || session;
      const lease = await core.readLease(store, session.id);
      return text({ editorOnline: core.isOnline(s), lastSeenMsAgo: s.lastSeen ? Date.now() - s.lastSeen : null, stopped: !!s.stopped, sessionPermissions: s.permissions, yourClient: actor.name, yourPermissions: actor.permissions, writeLockHeldBy: lease ? lease.name : null, sceneRevision: s.sceneRevision || 0, editorTitle: s.title, toolCount: (s.tools || []).length });
    } catch (e) { return fail(e); }
  });

  server.registerTool('mesheditor_get_scene_info', {
    title: 'Scene info', annotations: RO,
    description: 'Structured summary of the live scene: meshes, transforms, bounds, vertex counts, materials, selection. Call before modifying existing objects.',
    inputSchema: {},
  }, async () => { try { return text(await run('get_scene_info', {}, 'read')); } catch (e) { return fail(e); } });

  server.registerTool('mesheditor_screenshot', {
    description: 'Capture a PNG screenshot of the live viewport to visually inspect the model. Optionally set a camera view first.',
    inputSchema: {
      view: z.enum(['current', 'front', 'back', 'left', 'right', 'top', 'iso']).optional().describe('Camera preset applied before capture (default current).'),
      frameAll: z.boolean().optional().describe('Frame all meshes before capture.'),
      maxSize: z.number().int().min(128).max(1024).optional().describe('Max image edge in px (default 640, keeps payload small).'),
    },
    annotations: { title: 'Viewport screenshot', ...RO },
  }, async (a) => {
    try {
      const r = await run('capture_viewport_screenshot', a || {}, 'read', 30000);
      const m = /^data:(image\/[a-z0-9.+-]+);base64,(.+)$/i.exec(String(r && r.dataUrl || ''));
      if (!m) throw new Error('Editor returned no valid screenshot.');
      return { content: [{ type: 'image', mimeType: m[1], data: m[2] }, { type: 'text', text: JSON.stringify({ width: r.width, height: r.height }) }] };
    } catch (e) { return fail(e); }
  });

  server.registerTool('mesheditor_list_tools', {
    title: 'List modeling tools', annotations: RO,
    description: 'List the modeling tools registered in the paired editor with JSON parameter schemas (filter by substring).',
    inputSchema: { filter: z.string().optional() },
  }, async ({ filter }) => {
    try {
      const s = (await core.loadSession(store, session.id)) || session;
      let tools = (s.tools || []).filter((t) => !REMOTE_DENYLIST.has(t.name));
      const f = String(filter || '').toLowerCase();
      if (f) tools = tools.filter((t) => t.name.toLowerCase().includes(f) || String(t.description || '').toLowerCase().includes(f));
      return text({ count: tools.length, tools });
    } catch (e) { return fail(e); }
  });

  server.registerTool('mesheditor_call_tool', {
    description: 'Run one registered modeling tool (see mesheditor_list_tools). Prefer mesheditor_batch for several steps.',
    inputSchema: { toolName: z.string(), arguments: z.record(z.string(), z.any()).optional(), ...concurrency },
    annotations: { title: 'Run modeling tool', ...WR, destructiveHint: true },
  }, async ({ toolName, arguments: args, requestId, expectedRevision }) => {
    try {
      guardTool(toolName);
      return text(await run('execute_tool', { toolName, arguments: args || {} }, core.classifyTool(toolName), undefined, { idempotencyKey: requestId, expectedRevision }));
    } catch (e) { return fail(e); }
  });

  server.registerTool('mesheditor_batch', {
    description: `Run up to ${MAX_BATCH} tool calls in ONE round trip (saves Claude usage). The editor groups them into a single undo step and stops at the first error when stopOnError is true (default).`,
    inputSchema: {
      operations: z.array(z.object({ toolName: z.string(), arguments: z.record(z.string(), z.any()).optional() })).min(1).max(MAX_BATCH),
      stopOnError: z.boolean().optional(), ...concurrency,
    },
    annotations: { title: 'Batch modeling', ...WR, destructiveHint: true },
  }, async ({ operations, stopOnError, requestId, expectedRevision }) => {
    try {
      let kind = 'read';
      const rank = { read: 0, create: 1, export: 1, modify: 2, delete: 3 };
      for (const op of operations) {
        guardTool(op.toolName);
        const k = core.classifyTool(op.toolName);
        if (rank[k] > rank[kind]) kind = k;
        if ((session.permissions || {})[k] === false || (actor.permissions || {})[k] === false) throw new Error(`Permission "${k}" is not granted (operation "${op.toolName}").`);
      }
      return text(await run('batch', { operations, stopOnError: stopOnError !== false }, kind, 55000, { idempotencyKey: requestId, expectedRevision }));
    } catch (e) { return fail(e); }
  });

  for (const [name, cmd, desc] of [['mesheditor_undo', 'undo', 'Undo the last editor action.'], ['mesheditor_redo', 'redo', 'Redo the last undone action.']]) {
    server.registerTool(name, { description: desc, inputSchema: {}, annotations: { title: name.replace('mesheditor_', ''), ...WR } }, async () => { try { return text(await run(cmd, {}, 'modify')); } catch (e) { return fail(e); } });
  }

  server.registerTool('mesheditor_set_camera', {
    description: 'Set the editor camera (orbit angles in radians, radius, target) or frame everything. Use before screenshots.',
    inputSchema: {
      preset: z.enum(['front', 'back', 'left', 'right', 'top', 'iso']).optional(),
      alpha: z.number().optional(), beta: z.number().optional(), radius: z.number().positive().optional(),
      target: z.tuple([z.number(), z.number(), z.number()]).optional(), frameAll: z.boolean().optional(),
    },
    annotations: { title: 'Set camera', ...WR, idempotentHint: true },
  }, async (a) => { try { return text(await run('set_camera', a || {}, 'modify')); } catch (e) { return fail(e); } });

  server.registerTool('mesheditor_animate', {
    description: 'Create keyframe animation on a mesh/node transform and optionally play it. Frames are at the given fps. Property: position|rotation|scaling (rotation in degrees). Use action "stop" to stop all.',
    inputSchema: {
      action: z.enum(['create', 'play', 'stop', 'clear']).optional(),
      target: z.string().optional().describe('Mesh or node name.'),
      property: z.enum(['position', 'rotation', 'scaling']).optional(),
      keyframes: z.array(z.object({ frame: z.number().min(0), value: z.tuple([z.number(), z.number(), z.number()]) })).min(2).max(200).optional(),
      fps: z.number().min(1).max(60).optional(), loop: z.boolean().optional(), autoPlay: z.boolean().optional(),
    },
    annotations: { title: 'Keyframe animation', ...WR },
  }, async (a) => { try { return text(await run('animate', a || {}, 'modify')); } catch (e) { return fail(e); } });

  server.registerTool('mesheditor_export', {
    description: 'Export the scene as GLB, GLTF or OBJ. The editor validates the file (GLB header/JSON chunk) and reports size and counts; files <= 600 KB are returned inline as base64, larger ones are saved in the editor downloads.',
    inputSchema: { format: z.enum(['glb', 'gltf', 'obj']).optional(), selectedOnly: z.boolean().optional(), filename: z.string().max(60).optional() },
    annotations: { title: 'Export model', ...RO, readOnlyHint: false },
  }, async (a) => { try { return text(await run('export', a || {}, 'export', 55000)); } catch (e) { return fail(e); } });

  return server;
}

module.exports = { buildServer, REMOTE_DENYLIST, MAX_BATCH };
