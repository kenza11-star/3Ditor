import { NullEngine } from '@babylonjs/core';
import { describe, expect, it, vi } from 'vitest';
import { MeshEditorService } from '../../src/MeshEditorService';
import { MobilePerformanceService, nextScalingLevel, type AutosaveStore } from '../../src/services/MobilePerformanceService';
import { validateGlb } from '../../src/services/RemoteRelayService';

const mk = () => {
  const canvas = document.createElement('canvas');
  document.body.appendChild(canvas);
  return new MeshEditorService(canvas, { onSelectionChanged: vi.fn(), onSceneModified: vi.fn(), onHistoryChanged: vi.fn(), onToast: vi.fn(), onStatsUpdated: vi.fn() }, new NullEngine());
};
const memStore = (): AutosaveStore & { blob: Blob | null } => ({
  blob: null,
  async get() { return this.blob; },
  async set(b: Blob) { this.blob = b; },
  async clear() { this.blob = null; },
});

describe('adaptive resolution policy', () => {
  it('lowers resolution after sustained low fps, restores after sustained high fps, never leaves bounds', () => {
    const st = { slow: 0, fast: 0 };
    let level = 1;
    level = nextScalingLevel(level, 15, st);
    expect(level).toBe(1);
    level = nextScalingLevel(level, 15, st);
    expect(level).toBe(1.25);
    for (let i = 0; i < 40; i++) level = nextScalingLevel(level, 10, st);
    expect(level).toBe(2.5);
    for (let i = 0; i < 100; i++) level = nextScalingLevel(level, 60, st);
    expect(level).toBe(1);
    expect(nextScalingLevel(1.5, 40, st)).toBe(1.5);
  });
});

describe('autosave and recovery', () => {
  it('does nothing for an empty scene, saves a valid GLB after edits, and restores it', async () => {
    const service = mk();
    const store = memStore();
    const perf = new MobilePerformanceService({ service } as any, store);
    expect(await perf.saveNow()).toBe(false);
    perf.start();
    await service.aiAgent.executeToolCall('modeler_create_primitive', { name: 'Saved', type: 'box', size: 2 });
    service.events.onSceneModified?.();
    expect(await perf.saveNow()).toBe(true);
    expect(await perf.saveNow()).toBe(false); // unchanged since last save
    const buf = await store.blob!.arrayBuffer();
    expect(validateGlb(buf).meshes).toBeGreaterThanOrEqual(1);
    perf.dispose();
    service.dispose();

    const fresh = mk();
    expect(fresh.importedMeshes.length).toBe(0);
    const perf2 = new MobilePerformanceService({ service: fresh } as any, store);
    expect(await perf2.restore()).toBe(true);
    expect(fresh.importedMeshes.filter((m) => m.getTotalVertices() > 0).length).toBeGreaterThanOrEqual(1);
    fresh.dispose();
  });
});
