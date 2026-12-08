import { Animation, Vector3 } from '@babylonjs/core';
import { OBJExport } from '@babylonjs/serializers';
import type { MeshEditorAppHost } from './MeshEditorAppHost';

export type RelayStatus = 'unpaired' | 'pairing' | 'connecting' | 'online' | 'offline' | 'expired' | 'error';
export interface RelayPermissions {
  read: boolean;
  create: boolean;
  modify: boolean;
  delete: boolean;
  export: boolean;
}
export interface RelayLogEntry {
  t: number;
  text: string;
  level: 'info' | 'ok' | 'error';
}

const STORAGE_KEY = 'mesheditor.remoteRelay.v1';
/** Tools never executed from a remote command, regardless of what the server sends. */
const LOCAL_DENYLIST = new Set(['modeler_execute_babylon_code', 'modeler_babylon_mcp']);
const MAX_BATCH = 25;
const INLINE_EXPORT_LIMIT = 600 * 1024;

function classify(name: string): keyof RelayPermissions {
  if (/get_|list_|inspect|scene_info|screenshot/.test(name)) return 'read';
  if (/delete|remove|clear/.test(name)) return 'delete';
  if (/export/.test(name)) return 'export';
  if (/create|spawn|add_/.test(name)) return 'create';
  return 'modify';
}

/**
 * Remote MCP relay client. Pairs this editor with a hosted relay (same origin as the deployed app),
 * long-polls for commands issued by Claude through the Remote MCP endpoint and returns real results.
 * "online" is only reported after the server has accepted a heartbeat (register/poll) in the last 35 s.
 */
export class RemoteRelayService {
  public status: RelayStatus = 'unpaired';
  public statusDetail = '';
  public mcpUrl = '';
  public permissions: RelayPermissions = { read: true, create: true, modify: true, delete: false, export: true };
  public stopped = false;
  public busy: string | null = null;
  public log: RelayLogEntry[] = [];
  public tools: string[] = [];
  private sessionId = '';
  private editorKey = '';
  private lastOkAt = 0;
  private loopToken = 0;
  private abort: AbortController | null = null;
  private seen = new Set<string>();
  private listeners = new Set<() => void>();
  private failures = 0;
  public revision = 0;
  public pairCode = '';
  public pairCodeExpiresAt = 0;
  public clients: Array<{ id: string; name: string; permissions: RelayPermissions; lastUsed: number }> = [];
  public leaseHolder: string | null = null;
  private hooked = false;

  constructor(private readonly app: MeshEditorAppHost) {
    if (typeof window !== 'undefined') {
      // React to connectivity changes immediately instead of waiting for a long poll to fail.
      window.addEventListener('offline', () => {
        if (this.sessionId && this.status === 'online') {
          this.lastOkAt = 0;
          this.setStatus('offline', 'Device is offline. Waiting for network...');
          this.abort?.abort();
        }
      });
      window.addEventListener('online', () => {
        if (this.sessionId && this.status === 'offline') this.abort?.abort();
      });
    }
  }

  public onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  private emit(): void {
    this.listeners.forEach((fn) => {
      try {
        fn();
      } catch {
        /* ignore listener errors */
      }
    });
  }
  private addLog(text: string, level: RelayLogEntry['level'] = 'info'): void {
    this.log.push({ t: Date.now(), text, level });
    if (this.log.length > 80) this.log.shift();
    this.emit();
  }
  private setStatus(status: RelayStatus, detail = ''): void {
    this.status = status;
    this.statusDetail = detail;
    this.emit();
  }

  /** True only when the server confirmed a heartbeat recently. */
  public isVerified(): boolean {
    return this.status === 'online' && Date.now() - this.lastOkAt < 35000;
  }

  /** Resume a stored pairing on app start (no network write unless a pairing exists). */
  public start(): void {
    try {
      const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(STORAGE_KEY) : null;
      if (!raw) return;
      const s = JSON.parse(raw);
      if (!s?.sessionId || !s?.editorKey) return;
      this.sessionId = s.sessionId;
      this.editorKey = s.editorKey;
      this.mcpUrl = s.mcpUrl || '';
      void this.runLoop();
    } catch {
      /* ignore corrupt storage */
    }
  }

  public async pair(): Promise<void> {
    await this.stopLoop();
    this.setStatus('pairing', 'Creating secure session...');
    try {
      const res = await fetch('/api/relay/session', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: document.title || 'Mesh Editor' }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      this.sessionId = data.sessionId;
      this.editorKey = data.editorKey;
      this.mcpUrl = data.mcpUrl;
      this.permissions = data.permissions || this.permissions;
      this.stopped = false;
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ sessionId: this.sessionId, editorKey: this.editorKey, mcpUrl: this.mcpUrl }));
      this.addLog('Paired. Add the MCP URL to Claude as a custom connector.', 'ok');
      void this.runLoop();
    } catch (err: any) {
      this.setStatus('error', `Pairing failed: ${err?.message || err}`);
    }
  }

  public async disconnect(): Promise<void> {
    await this.stopLoop();
    try {
      if (this.sessionId) await this.api('/api/relay/disconnect', 'POST', {});
    } catch {
      /* server may already have expired the session */
    }
    localStorage.removeItem(STORAGE_KEY);
    this.sessionId = '';
    this.editorKey = '';
    this.mcpUrl = '';
    this.pairCode = '';
    this.clients = [];
    this.tools = [];
    this.setStatus('unpaired');
    this.addLog('Disconnected. The old connector URL no longer works.');
  }

  public async setStopped(stopped: boolean): Promise<void> {
    this.stopped = stopped;
    this.emit();
    if (stopped) this.abort?.abort();
    await this.pushControl({ stopped });
    this.addLog(stopped ? 'EMERGENCY STOP: editing commands blocked.' : 'Editing resumed.', stopped ? 'error' : 'ok');
  }

  public async setPermission(key: keyof RelayPermissions, value: boolean): Promise<void> {
    this.permissions = { ...this.permissions, [key]: value };
    this.emit();
    await this.pushControl({ permissions: { [key]: value } });
  }

  private async pushControl(body: any): Promise<void> {
    try {
      const r = await this.api('/api/relay/control', 'POST', body);
      if (r.permissions) this.permissions = r.permissions;
    } catch (err: any) {
      this.addLog(`Could not sync control state: ${err?.message || err}`, 'error');
    }
  }

  private async api(path: string, method: 'GET' | 'POST', body?: any, signal?: AbortSignal): Promise<any> {
    const res = await fetch(path, {
      method,
      signal,
      headers: { 'Content-Type': 'application/json', 'X-Session-Id': this.sessionId, Authorization: `Bearer ${this.editorKey}` },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (res.status === 401) {
      const e: any = new Error('expired');
      e.code = 401;
      throw e;
    }
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }

  private async stopLoop(): Promise<void> {
    this.loopToken++;
    this.abort?.abort();
  }

  private registerPayload() {
    const reg: any = (this.app as any).service?.aiAgent?.toolRegistry;
    const tools = (reg?.getOpenAITools?.() || [])
      .map((t: any) => ({ name: t?.function?.name || '', description: t?.function?.description || '', inputSchema: t?.function?.parameters || { type: 'object', properties: {} } }))
      .filter((t: any) => t.name && !LOCAL_DENYLIST.has(t.name));
    this.tools = tools.map((t: any) => t.name);
    return { title: document.title || 'Mesh Editor', tools };
  }

  /** Counts every scene change (Claude's or the user's) so clients can detect conflicting edits. */
  private hookRevision(): void {
    const service: any = (this.app as any).service;
    if (this.hooked || !service?.events) return;
    this.hooked = true;
    const prev = service.events.onSceneModified;
    service.events.onSceneModified = (...a: any[]) => {
      this.revision++;
      return prev?.(...a);
    };
  }

  public async createPairCode(): Promise<void> {
    try {
      const r = await this.api('/api/relay/paircode', 'POST', {});
      this.pairCode = r.code;
      this.pairCodeExpiresAt = Date.now() + (r.expiresInSeconds || 600) * 1000;
      this.addLog('Pairing code created (valid 10 min, single use).', 'ok');
    } catch (err: any) {
      this.addLog(`Could not create pairing code: ${err?.message || err}`, 'error');
    }
    this.emit();
  }

  public async refreshClients(): Promise<void> {
    if (!this.sessionId || this.status !== 'online') return;
    try {
      const r = await this.api('/api/relay/clients', 'GET');
      this.clients = r.clients || [];
      this.leaseHolder = r.lease?.name || null;
      this.emit();
    } catch {
      /* transient */
    }
  }

  public async setClientPermission(id: string, key: keyof RelayPermissions, value: boolean): Promise<void> {
    await this.api('/api/relay/client-control', 'POST', { id, permissions: { [key]: value } }).catch((e) => this.addLog(`Client update failed: ${e?.message || e}`, 'error'));
    await this.refreshClients();
  }

  public async revokeClient(id: string): Promise<void> {
    await this.api('/api/relay/client-control', 'POST', { id, revoke: true }).catch((e) => this.addLog(`Revoke failed: ${e?.message || e}`, 'error'));
    this.addLog('Client access revoked.', 'ok');
    await this.refreshClients();
  }

  private async runLoop(): Promise<void> {
    const token = ++this.loopToken;
    this.hookRevision();
    this.failures = 0;
    this.setStatus('connecting', 'Verifying with server...');
    try {
      const r = await this.api('/api/relay/register', 'POST', this.registerPayload());
      this.permissions = r.permissions || this.permissions;
      this.stopped = !!r.stopped;
      this.lastOkAt = Date.now();
      this.setStatus('online');
      this.addLog(`Verified. ${this.tools.length} tools registered.`, 'ok');
    } catch (err: any) {
      if (err?.code === 401) return this.expire();
      this.setStatus('offline', `Server unreachable: ${err?.message || err}`);
    }
    while (token === this.loopToken) {
      this.abort = new AbortController();
      const timer = setTimeout(() => this.abort?.abort(), 32000);
      try {
        const r = await this.api(`/api/relay/poll?wait=20&rev=${this.revision}`, 'GET', undefined, this.abort.signal);
        clearTimeout(timer);
        this.failures = 0;
        this.lastOkAt = Date.now();
        this.permissions = r.permissions || this.permissions;
        this.stopped = !!r.stopped;
        if (this.status !== 'online') {
          this.setStatus('online');
          this.addLog('Reconnected.', 'ok');
          await this.api('/api/relay/register', 'POST', this.registerPayload()).catch(() => undefined);
        }
        for (const cmd of r.commands || []) {
          if (token !== this.loopToken) break;
          await this.handle(cmd);
        }
      } catch (err: any) {
        clearTimeout(timer);
        if (token !== this.loopToken) return;
        if (err?.code === 401) return this.expire();
        if (err?.name === 'AbortError') {
          if (typeof navigator !== 'undefined' && navigator.onLine === false) await new Promise((res) => setTimeout(res, 1500));
          continue;
        }
        this.failures++;
        this.setStatus('offline', `Connection lost (${err?.message || err}). Retrying...`);
        const delay = Math.min(1000 * 2 ** Math.min(this.failures, 5), 30000);
        await new Promise((res) => setTimeout(res, delay));
      }
    }
  }

  private expire(): void {
    localStorage.removeItem(STORAGE_KEY);
    this.setStatus('expired', 'Session expired or revoked. Pair again and update the connector URL in Claude.');
    this.addLog('Session expired.', 'error');
  }

  private async handle(cmd: { id: string; command: string; args: any; kind?: string }): Promise<void> {
    if (this.seen.has(cmd.id)) return; // duplicate delivery: never execute twice
    this.seen.add(cmd.id);
    if (this.seen.size > 500) this.seen.delete(this.seen.values().next().value as string);
    const label = cmd.command === 'execute_tool' ? cmd.args?.toolName : cmd.command;
    this.busy = label;
    this.addLog(`Running ${label}...`);
    const t0 = performance.now();
    try {
      const result = await this.execute(cmd.command, cmd.args || {});
      await this.api('/api/relay/result', 'POST', { id: cmd.id, ok: true, result, revision: this.revision });
      this.addLog(`${label} done (${Math.round(performance.now() - t0)} ms)`, 'ok');
    } catch (err: any) {
      const msg = err?.message || String(err);
      await this.api('/api/relay/result', 'POST', { id: cmd.id, ok: false, error: msg, revision: this.revision }).catch(() => undefined);
      this.addLog(`${label} failed: ${msg}`, 'error');
    } finally {
      this.busy = null;
      this.emit();
    }
  }

  private checkAllowed(kind: keyof RelayPermissions): void {
    if (this.stopped && kind !== 'read') throw new Error('Emergency stop is active.');
    if (this.permissions[kind] === false) throw new Error(`Permission "${kind}" is disabled.`);
  }

  private refreshUI(): void {
    try {
      const a = this.app as any;
      a.updateOutliner?.();
      a.updatePropertiesUI?.();
      a.service?.getScene?.()?.render();
    } catch {
      /* ignore */
    }
  }

  private async runTool(toolName: string, args: any): Promise<any> {
    if (LOCAL_DENYLIST.has(toolName)) throw new Error(`Tool "${toolName}" is disabled for remote connections.`);
    const agent: any = (this.app as any).service.aiAgent;
    if (!agent.toolRegistry?.has?.(toolName)) throw new Error(`Unknown tool "${toolName}".`);
    this.checkAllowed(classify(toolName));
    const raw = await agent.executeToolCall(toolName, args || {});
    return { toolName, output: raw };
  }


  /** Runs fn and registers ONE undo step covering new meshes, transform/material changes and captured sub-actions. */
  private async withUndo<T>(service: any, label: string, fn: () => Promise<T>): Promise<T> {
    const agent: any = service.aiAgent;
    const live = () => service.importedMeshes.filter((m: any) => !service.isEditorHelper(m) && !m.isDisposed());
    const before = new Set<any>(live());
    const pre = new Map<any, any>();
    for (const m of before) {
      pre.set(m, { pos: m.position.clone(), rot: m.rotation.clone(), scale: m.scaling.clone(), mat: m.material, visible: m.isVisible, enabled: m.isEnabled() });
    }
    service.beginActionCapture();
    let subs: any[] = [];
    let closed = false;
    const close = () => {
      if (!closed) {
        closed = true;
        subs = service.endActionCapture();
      }
    };
    try {
      return await fn();
    } finally {
      close();
      service.importedMeshes = live();
      const created = service.importedMeshes.filter((m: any) => !before.has(m));
      let changed = created.length > 0 || subs.length > 0;
      if (!changed) {
        for (const [m, st] of pre) {
          if (m.isDisposed()) continue;
          if (!m.position.equals(st.pos) || !m.rotation.equals(st.rot) || !m.scaling.equals(st.scale) || m.material !== st.mat || m.isVisible !== st.visible) {
            changed = true;
            break;
          }
        }
      }
      if (changed) agent.registerUndoRedoRecord(label, before, pre, created, subs);
    }
  }

  private async execute(command: string, args: any): Promise<any> {
    const service: any = (this.app as any).service;
    if (!service?.aiAgent) throw new Error('Mesh Editor service is not initialized.');
    switch (command) {
      case 'get_scene_info':
        this.checkAllowed('read');
        return service.aiAgent.buildSceneSummary();
      case 'capture_viewport_screenshot':
        this.checkAllowed('read');
        return this.screenshot(service, args);
      case 'undo':
        this.checkAllowed('modify');
        service.undo();
        this.refreshUI();
        return { status: 'ok', action: 'undo', canUndo: service.canUndo?.(), canRedo: service.canRedo?.() };
      case 'redo':
        this.checkAllowed('modify');
        service.redo();
        this.refreshUI();
        return { status: 'ok', action: 'redo', canUndo: service.canUndo?.(), canRedo: service.canRedo?.() };
      case 'execute_tool': {
        const r = await this.withUndo(service, `Claude: ${String(args.toolName || '').replace(/^modeler_/, '')}`, () => this.runTool(String(args.toolName || ''), args.arguments));
        this.refreshUI();
        return r;
      }
      case 'batch':
        return this.batch(service, args);
      case 'set_camera':
        this.checkAllowed('modify');
        return this.setCamera(service, args);
      case 'animate':
        this.checkAllowed('modify');
        return this.animate(service, args);
      case 'export':
        this.checkAllowed('export');
        return this.exportModel(service, args);
      default:
        throw new Error(`Unknown relay command "${command}".`);
    }
  }

  private async batch(service: any, args: any): Promise<any> {
    const ops: Array<{ toolName: string; arguments?: any }> = Array.isArray(args.operations) ? args.operations : [];
    if (!ops.length || ops.length > MAX_BATCH) throw new Error(`Batch needs 1-${MAX_BATCH} operations.`);
    for (const op of ops) {
      if (LOCAL_DENYLIST.has(op.toolName)) throw new Error(`Tool "${op.toolName}" is disabled for remote connections.`);
      this.checkAllowed(classify(op.toolName));
    }
    const stopOnError = args.stopOnError !== false;
    const results: any[] = [];
    await this.withUndo(service, `Claude batch (${ops.length} steps)`, async () => {
      for (let i = 0; i < ops.length; i++) {
        if (this.stopped) {
          results.push({ index: i, ok: false, error: 'Emergency stop.' });
          break;
        }
        this.busy = `${ops[i].toolName} (${i + 1}/${ops.length})`;
        this.emit();
        try {
          const r = await this.runTool(ops[i].toolName, ops[i].arguments);
          results.push({ index: i, ok: true, toolName: ops[i].toolName, output: r.output });
        } catch (err: any) {
          results.push({ index: i, ok: false, toolName: ops[i].toolName, error: err?.message || String(err) });
          if (stopOnError) break;
        }
      }
    });
    this.refreshUI();
    const failed = results.filter((r) => !r.ok).length;
    return { executed: results.length, failed, undoGroup: 'single step', results };
  }

  private screenshot(service: any, args: any): any {
    const scene = service.getScene?.() || service.scene;
    if (args.frameAll) this.frameAll(service);
    if (args.view && args.view !== 'current') this.setCamera(service, { preset: args.view });
    scene.render();
    const src: HTMLCanvasElement = service.canvas;
    const max = Math.min(Number(args.maxSize) || 640, 1024);
    const scale = Math.min(1, max / Math.max(src.width, src.height));
    const w = Math.max(1, Math.round(src.width * scale));
    const h = Math.max(1, Math.round(src.height * scale));
    const out = document.createElement('canvas');
    out.width = w;
    out.height = h;
    const ctx = out.getContext('2d');
    if (!ctx) throw new Error('2D canvas unavailable for screenshot.');
    ctx.drawImage(src, 0, 0, w, h);
    return { mimeType: 'image/png', width: w, height: h, dataUrl: out.toDataURL('image/png') };
  }

  private frameAll(service: any): void {
    const meshes = (service.importedMeshes || []).filter((m: any) => m.isEnabled?.() && m.getTotalVertices?.() > 0);
    if (!meshes.length) return;
    let min = new Vector3(Infinity, Infinity, Infinity);
    let max = new Vector3(-Infinity, -Infinity, -Infinity);
    for (const m of meshes) {
      m.computeWorldMatrix(true);
      const b = m.getBoundingInfo().boundingBox;
      min = Vector3.Minimize(min, b.minimumWorld);
      max = Vector3.Maximize(max, b.maximumWorld);
    }
    const center = min.add(max).scale(0.5);
    const radius = Math.max(0.5, max.subtract(min).length() * 0.9);
    service.camera.position = center.add(new Vector3(radius, radius * 0.7, -radius));
    service.camera.setTarget(center);
  }

  private setCamera(service: any, a: any): any {
    const cam = service.camera;
    if (a.frameAll) this.frameAll(service);
    const target: Vector3 = a.target ? new Vector3(a.target[0], a.target[1], a.target[2]) : Vector3.Zero();
    const dist = Number(a.radius) || Math.max(3, Vector3.Distance(cam.position, target) || 6);
    const dirs: Record<string, Vector3> = {
      front: new Vector3(0, 0, -1),
      back: new Vector3(0, 0, 1),
      left: new Vector3(-1, 0, 0),
      right: new Vector3(1, 0, 0),
      top: new Vector3(0, 1, -0.001),
      iso: new Vector3(1, 0.8, -1).normalize(),
    };
    if (a.preset && dirs[a.preset]) {
      cam.position = target.add(dirs[a.preset].scale(dist));
      cam.setTarget(target);
    } else if (a.alpha !== undefined || a.beta !== undefined) {
      const alpha = a.alpha ?? 0;
      const beta = a.beta ?? 1.1;
      cam.position = target.add(new Vector3(dist * Math.sin(beta) * Math.cos(alpha), dist * Math.cos(beta), dist * Math.sin(beta) * Math.sin(alpha)));
      cam.setTarget(target);
    }
    service.scene.render();
    return { position: cam.position.asArray(), target: target.asArray() };
  }

  private animate(service: any, a: any): any {
    const scene = service.scene;
    const action = a.action || 'create';
    if (action === 'stop') {
      scene.stopAllAnimations();
      return { status: 'stopped' };
    }
    const node: any = scene.getNodeByName(a.target) || scene.getMeshByName(a.target);
    if (!node) throw new Error(`Target "${a.target}" not found in scene.`);
    if (action === 'clear') {
      scene.stopAnimation(node);
      node.animations = [];
      return { status: 'cleared', target: a.target };
    }
    if (action === 'play') {
      scene.beginAnimation(node, 0, 1e6, !!a.loop);
      return { status: 'playing', target: a.target };
    }
    const prop = a.property || 'position';
    const fps = a.fps || 30;
    const keys = (a.keyframes || []).slice().sort((x: any, y: any) => x.frame - y.frame);
    if (keys.length < 2) throw new Error('At least 2 keyframes are required.');
    const toVec = (v: number[]) => (prop === 'rotation' ? new Vector3(v[0] * (Math.PI / 180), v[1] * (Math.PI / 180), v[2] * (Math.PI / 180)) : new Vector3(v[0], v[1], v[2]));
    const anim = new Animation(`claude_${prop}`, prop, fps, Animation.ANIMATIONTYPE_VECTOR3, a.loop ? Animation.ANIMATIONLOOPMODE_CYCLE : Animation.ANIMATIONLOOPMODE_CONSTANT);
    anim.setKeys(keys.map((k: any) => ({ frame: k.frame, value: toVec(k.value) })));
    node.animations = (node.animations || []).filter((x: Animation) => x.targetProperty !== prop);
    node.animations.push(anim);
    const last = keys[keys.length - 1].frame;
    if (a.autoPlay !== false) scene.beginAnimation(node, keys[0].frame, last, !!a.loop);
    return { status: a.autoPlay !== false ? 'playing' : 'created', target: a.target, property: prop, frames: [keys[0].frame, last], durationSeconds: (last - keys[0].frame) / fps };
  }

  private async exportModel(service: any, a: any): Promise<any> {
    const format = String(a.format || 'glb').toLowerCase();
    const name = String(a.filename || 'claude_model').replace(/[^\w.-]+/g, '_').slice(0, 60);
    if (format === 'glb') {
      const blob: Blob = await service.exportToGLBBlob(name);
      const buf = await blob.arrayBuffer();
      const info = validateGlb(buf);
      this.download(blob, `${name}.glb`);
      return { format: 'glb', filename: `${name}.glb`, bytes: buf.byteLength, valid: true, ...info, base64: buf.byteLength <= INLINE_EXPORT_LIMIT ? toBase64(buf) : undefined, note: buf.byteLength > INLINE_EXPORT_LIMIT ? 'Too large to inline; saved to the editor device downloads.' : undefined };
    }
    if (format === 'obj') {
      const meshes = (service.importedMeshes || []).filter((m: any) => m.getTotalVertices?.() > 0);
      if (!meshes.length) throw new Error('No meshes to export.');
      const text = OBJExport.OBJ(meshes as any, false, '', true);
      const blob = new Blob([text], { type: 'text/plain' });
      this.download(blob, `${name}.obj`);
      return { format: 'obj', filename: `${name}.obj`, bytes: blob.size, meshes: meshes.length, vertexLines: (text.match(/^v /gm) || []).length, text: blob.size <= INLINE_EXPORT_LIMIT ? text : undefined };
    }
    if (format === 'gltf') {
      await service.exportCurrentModel({ format: 'gltf', filename: name, selectedOnly: !!a.selectedOnly });
      return { format: 'gltf', filename: `${name}.gltf`, note: 'Saved to the editor device downloads (gltf + bin).' };
    }
    throw new Error(`Unsupported export format "${format}".`);
  }

  private download(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 4000);
  }

  public dispose(): void {
    this.loopToken++;
    this.abort?.abort();
    this.listeners.clear();
  }
}

export function validateGlb(buf: ArrayBuffer): { version: number; meshes: number; nodes: number; materials: number; animations: number } {
  const dv = new DataView(buf);
  if (buf.byteLength < 20 || dv.getUint32(0, true) !== 0x46546c67) throw new Error('Invalid GLB: bad magic header.');
  const version = dv.getUint32(4, true);
  if (version !== 2) throw new Error(`Invalid GLB: unsupported version ${version}.`);
  if (dv.getUint32(8, true) !== buf.byteLength) throw new Error('Invalid GLB: length mismatch.');
  const jsonLen = dv.getUint32(12, true);
  if (dv.getUint32(16, true) !== 0x4e4f534a) throw new Error('Invalid GLB: first chunk is not JSON.');
  const json = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 20, jsonLen)));
  return { version, meshes: json.meshes?.length || 0, nodes: json.nodes?.length || 0, materials: json.materials?.length || 0, animations: json.animations?.length || 0 };
}

function toBase64(buf: ArrayBuffer): string {
  let s = '';
  const bytes = new Uint8Array(buf);
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
