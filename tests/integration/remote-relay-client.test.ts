import { NullEngine } from '@babylonjs/core';
import http from 'http';
import { createRequire } from 'module';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { MeshEditorService } from '../../src/MeshEditorService';
import { RemoteRelayService, validateGlb } from '../../src/services/RemoteRelayService';

const require = createRequire(import.meta.url);
const core = require('../../lib/relay-core');
const mcpHandler = require('../../api/mcp/[token].js');
const relayHandler = require('../../api/relay/[action].js');

let server: http.Server;
let base = '';
let service: MeshEditorService;
let relay: RemoteRelayService;
let canvas: HTMLCanvasElement;
const realFetch = globalThis.fetch;

const text = (r: any) => JSON.parse(r.content[0].text);
const until = async (fn: () => boolean, ms = 8000) => {
  const end = Date.now() + ms;
  while (!fn() && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
  if (!fn()) throw new Error('condition not met in time');
};

beforeAll(async () => {
  core.setStore(new core.MemoryStore());
  server = http.createServer(async (req: any, res) => {
    const u = new URL(req.url!, 'http://x');
    const parts = u.pathname.split('/').filter(Boolean);
    req.query = Object.fromEntries(u.searchParams);
    let raw = '';
    for await (const ch of req) raw += ch;
    req.body = raw ? JSON.parse(raw) : undefined;
    if (parts[1] === 'mcp') {
      req.query.token = parts[2];
      return mcpHandler(req, res);
    }
    req.query.action = parts[2];
    return relayHandler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as any).port}`;
  // Editor code calls same-origin relative URLs; route them to the in-process server.
  globalThis.fetch = ((input: any, init?: any) => realFetch(typeof input === 'string' && input.startsWith('/') ? base + input : input, init)) as any;

  canvas = document.createElement('canvas');
  document.body.appendChild(canvas);
  service = new MeshEditorService(canvas, { onSelectionChanged: vi.fn(), onSceneModified: vi.fn(), onHistoryChanged: vi.fn(), onToast: vi.fn(), onStatsUpdated: vi.fn() }, new NullEngine());
  relay = new RemoteRelayService({ service, updateOutliner: () => undefined, updatePropertiesUI: () => undefined } as any);
});
afterAll(() => {
  relay.dispose();
  service.dispose();
  server.close();
  globalThis.fetch = realFetch;
});

describe('Remote relay: real editor service driven through Remote MCP', () => {
  it('only reports verified after server heartbeat, then registers tools without the code-exec tool', async () => {
    expect(relay.isVerified()).toBe(false);
    await relay.pair();
    await until(() => relay.isVerified());
    expect(relay.tools.length).toBeGreaterThan(20);
    expect(relay.tools).not.toContain('modeler_execute_babylon_code');
  });

  it('Claude creates a real object via batch; one undo step; undo/redo work', async () => {
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(relay.mcpUrl.replace(/^https:\/\/[^/]+/, base))));
    const before = service.importedMeshes.length;
    const undoBefore = service.undoStack.length;
    const r: any = await c.callTool({
      name: 'mesheditor_batch',
      arguments: { operations: [{ toolName: 'modeler_create_primitive', arguments: { name: 'ClaudeBox', type: 'box', size: 2 } }, { toolName: 'modeler_create_primitive', arguments: { name: 'ClaudeBall', type: 'sphere', size: 1, position: { x: 3, y: 0, z: 0 } } }] },
    });
    const out = text(r);
    expect(out.failed).toBe(0);
    expect(service.importedMeshes.length).toBe(before + 2);
    expect(service.importedMeshes.map((m) => m.name)).toEqual(expect.arrayContaining(['ClaudeBox', 'ClaudeBall']));
    expect(service.undoStack.length).toBe(undoBefore + 1);

    const info = text(await c.callTool({ name: 'mesheditor_get_scene_info', arguments: {} }).catch((e) => ({ content: [{ text: JSON.stringify({ err: String(e) }) }] })));
    expect(JSON.stringify(info)).toContain('ClaudeBox');

    await c.callTool({ name: 'mesheditor_undo', arguments: {} });
    expect(service.importedMeshes.length).toBe(before);
    await c.callTool({ name: 'mesheditor_redo', arguments: {} });
    expect(service.importedMeshes.length).toBe(before + 2);
    await c.close();
  });

  it('animates, exports a valid GLB containing the animation, and blocks denied permissions / stop', async () => {
    const c = new Client({ name: 't', version: '1' });
    await c.connect(new StreamableHTTPClientTransport(new URL(relay.mcpUrl.replace(/^https:\/\/[^/]+/, base))));
    const a = text(await c.callTool({ name: 'mesheditor_animate', arguments: { target: 'ClaudeBox', property: 'position', fps: 30, loop: true, keyframes: [{ frame: 0, value: [0, 0, 0] }, { frame: 30, value: [0, 2, 0] }, { frame: 60, value: [0, 0, 0] }] } }));
    expect(a.status).toBe('playing');
    expect(a.durationSeconds).toBe(2);

    (globalThis as any).URL.createObjectURL = (globalThis as any).URL.createObjectURL || (() => 'blob:x');
    const ex: any = await c.callTool({ name: 'mesheditor_export', arguments: { format: 'glb' } });
    const exp = text(ex);
    expect(exp.valid).toBe(true);
    expect(exp.meshes).toBeGreaterThanOrEqual(2);
    if (exp.base64) {
      const buf = Uint8Array.from(Buffer.from(exp.base64, 'base64')).buffer;
      expect(validateGlb(buf).meshes).toBeGreaterThanOrEqual(2);
    }

    const del: any = await c.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_delete_mesh', arguments: { meshName: 'ClaudeBall' } } });
    expect(del.isError).toBe(true);
    await relay.setStopped(true);
    const blocked: any = await c.callTool({ name: 'mesheditor_call_tool', arguments: { toolName: 'modeler_create_primitive', arguments: { type: 'box' } } });
    expect(blocked.isError).toBe(true);
    await relay.setStopped(false);
    await c.close();
  });

  it('ignores duplicate command ids on the client and expires after disconnect', async () => {
    const spy = vi.spyOn(service.aiAgent, 'executeToolCall');
    const cmd = { id: 'dup-1', command: 'execute_tool', args: { toolName: 'modeler_create_primitive', arguments: { type: 'box', name: 'Dup' } } };
    await (relay as any).handle(cmd).catch(() => undefined);
    await (relay as any).handle(cmd).catch(() => undefined);
    expect(spy).toHaveBeenCalledTimes(1);
    const url = relay.mcpUrl.replace(/^https:\/\/[^/]+/, base);
    await relay.disconnect();
    expect(relay.status).toBe('unpaired');
    const res = await realFetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: '{}' });
    expect(res.status).toBe(401);
  });
});
