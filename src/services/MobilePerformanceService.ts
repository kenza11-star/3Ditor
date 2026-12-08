import type { MeshEditorAppHost } from './MeshEditorAppHost';

export interface AutosaveStore {
  get(): Promise<Blob | null>;
  set(blob: Blob): Promise<void>;
  clear(): Promise<void>;
}

/** Autosave slot in IndexedDB (one GLB). Failures are swallowed: autosave must never break editing. */
export class IndexedDbAutosaveStore implements AutosaveStore {
  private open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('mesheditor-autosave', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('slot');
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  private async tx<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await this.open();
    return new Promise((resolve, reject) => {
      const r = fn(db.transaction('slot', mode).objectStore('slot'));
      r.onsuccess = () => {
        db.close();
        resolve(r.result);
      };
      r.onerror = () => {
        db.close();
        reject(r.error);
      };
    });
  }
  public async get(): Promise<Blob | null> {
    return ((await this.tx('readonly', (s) => s.get('latest'))) as Blob | undefined) ?? null;
  }
  public async set(blob: Blob): Promise<void> {
    await this.tx('readwrite', (s) => s.put(blob, 'latest'));
  }
  public async clear(): Promise<void> {
    await this.tx('readwrite', (s) => s.delete('latest'));
  }
}

export interface ScalingState {
  slow: number;
  fast: number;
}

/**
 * Pure policy for adaptive render resolution. level 1 = full canvas resolution, 2 = half.
 * Drops resolution after 2 consecutive slow samples, restores after 4 consecutive fast ones.
 */
export function nextScalingLevel(level: number, fps: number, state: ScalingState, base = 1, max = 2.5): number {
  if (fps > 0 && fps < 24) {
    state.slow++;
    state.fast = 0;
  } else if (fps >= 52) {
    state.fast++;
    state.slow = 0;
  } else {
    state.slow = 0;
    state.fast = 0;
  }
  if (state.slow >= 2 && level < max) {
    state.slow = 0;
    return Math.min(max, level + 0.25);
  }
  if (state.fast >= 4 && level > base) {
    state.fast = 0;
    return Math.max(base, level - 0.25);
  }
  return level;
}

/** Low-end Android helpers: adaptive resolution and local GLB autosave with recovery. */
export class MobilePerformanceService {
  private timer: ReturnType<typeof setInterval> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private state: ScalingState = { slow: 0, fast: 0 };
  private saving = false;
  private lastSavedRevision = -1;
  private revision = 0;

  constructor(private readonly app: MeshEditorAppHost, private readonly store: AutosaveStore = new IndexedDbAutosaveStore()) {}

  private get service(): any {
    return (this.app as any).service;
  }

  public start(): void {
    const service = this.service;
    if (!service) return;
    const prev = service.events?.onSceneModified;
    service.events.onSceneModified = (...a: any[]) => {
      this.revision++;
      this.scheduleSave();
      return prev?.(...a);
    };
    this.timer = setInterval(() => this.tickResolution(), 2000);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') void this.saveNow();
      });
    }
    setTimeout(() => void this.offerRestore(), 1500);
  }

  private tickResolution(): void {
    const engine = this.service?.engine;
    if (!engine || typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
    const level = engine.getHardwareScalingLevel?.() ?? 1;
    const next = nextScalingLevel(level, engine.getFps?.() ?? 0, this.state);
    if (next !== level) engine.setHardwareScalingLevel(next);
  }

  private scheduleSave(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => void this.saveNow(), 6000);
  }

  /** Writes the current scene as GLB into the autosave slot. Returns true if something was saved. */
  public async saveNow(): Promise<boolean> {
    const service = this.service;
    if (this.saving || !service || this.revision === this.lastSavedRevision) return false;
    const meshes = (service.importedMeshes || []).filter((m: any) => m.getTotalVertices?.() > 0);
    if (!meshes.length) return false;
    this.saving = true;
    try {
      const blob: Blob = await service.exportToGLBBlob('autosave');
      await this.store.set(blob);
      this.lastSavedRevision = this.revision;
      return true;
    } catch {
      return false;
    } finally {
      this.saving = false;
    }
  }

  /** Imports the autosaved scene if the editor is empty. Returns true if restored. */
  public async restore(): Promise<boolean> {
    const service = this.service;
    const blob = await this.store.get().catch(() => null);
    if (!blob || !service) return false;
    await service.importFile(new File([blob], 'autosave.glb', { type: 'model/gltf-binary' }));
    return true;
  }

  private async offerRestore(): Promise<void> {
    try {
      const empty = !(this.service.importedMeshes || []).some((m: any) => m.getTotalVertices?.() > 0);
      const blob = empty ? await this.store.get() : null;
      if (blob && window.confirm('Recover the last autosaved project?')) await this.restore();
      else if (blob) await this.store.clear();
    } catch {
      /* ignore */
    }
  }

  public dispose(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.saveTimer) clearTimeout(this.saveTimer);
  }
}
