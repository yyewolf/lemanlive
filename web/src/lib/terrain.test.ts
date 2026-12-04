import { afterEach, describe, expect, it, vi } from 'vitest';
import { groundEpoch } from './ground';
import { applyRelief, DEM, DEM_TILES, loadRelief, saveRelief, SHADE, shareCameraElevation } from './terrain';

const fakeStorage = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

afterEach(() => vi.unstubAllGlobals());

describe('loadRelief / saveRelief', () => {
  it('is relief until flat is chosen, and remembers the choice', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(loadRelief()).toBe('relief');
    saveRelief('flat');
    expect(loadRelief()).toBe('flat');
    saveRelief('relief');
    expect(loadRelief()).toBe('relief');
  });
  it('is relief when something else is stored or storage is unavailable', () => {
    vi.stubGlobal('localStorage', fakeStorage({ 'lemanlive.relief': 'yes' }));
    expect(loadRelief()).toBe('relief');
    const boom = () => {
      throw new Error('denied');
    };
    vi.stubGlobal('localStorage', { getItem: boom, setItem: boom });
    expect(loadRelief()).toBe('relief');
    expect(() => saveRelief('flat')).not.toThrow();
  });
});

type Layer = { id: string; type: string; source?: string };

/** A map with a style of a background, a fill, a line and a symbol layer; `loaded` false until `load()`. */
function fakeMap(loaded = true) {
  const layers: Layer[] = [
    { id: 'background', type: 'background' },
    { id: 'water', type: 'fill' },
    { id: 'road', type: 'line' },
    { id: 'place', type: 'symbol' },
  ];
  const sources = new Map<string, { type: string; tiles: string[]; encoding: string; attribution: string }>();
  const handlers = new Map<string, ((e: unknown) => void)[]>();
  let terrain: { source: string } | null = null;
  const on = (type: string, f: (e: unknown) => void) => void handlers.set(type, [...(handlers.get(type) ?? []), f]);
  const map = {
    getStyle: () => {
      if (!loaded) throw new Error('style not loaded');
      return { layers };
    },
    getSource: (id: string) => sources.get(id),
    addSource: (id: string, s: never) => void sources.set(id, s),
    getLayer: (id: string) => layers.find((l) => l.id === id),
    addLayer: (l: Layer, before?: string) => void layers.splice(before ? layers.findIndex((x) => x.id === before) : layers.length, 0, l),
    removeLayer: (id: string) => void layers.splice(layers.findIndex((l) => l.id === id), 1),
    getTerrain: () => terrain,
    setTerrain: (t: { source: string } | null) => void (terrain = t),
    getCameraTargetElevation: () => 412,
    on,
    once: on,
  };
  return {
    map: map as never,
    layers,
    sources,
    terrain: () => terrain,
    fire: (type: string, e: unknown = {}) => handlers.get(type)?.forEach((f) => f(e)),
    load: () => {
      loaded = true;
      handlers.get('style.load')?.forEach((f) => f({}));
    },
  };
}

describe('applyRelief', () => {
  it('on the dark map: the ground takes Mapterhorn\'s elevation and the slopes are shaded under the roads and the names', () => {
    const f = fakeMap();
    applyRelief(f.map, true, 'dark');
    expect(f.terrain()).toEqual({ source: DEM });
    const dem = f.sources.get(DEM)!;
    expect([dem.type, dem.tiles, dem.encoding]).toEqual(['raster-dem', [DEM_TILES], 'terrarium']);
    expect(dem.attribution).toContain('Mapterhorn');
    expect(f.layers.map((l) => l.id)).toEqual(['background', 'water', SHADE, 'road', 'place']);
    // the shading has a source of its own
    expect(f.layers.find((l) => l.id === SHADE)!.source).not.toBe(DEM);
  });

  it('over the photograph: relief without the shading, which comes back with the dark map', () => {
    const f = fakeMap();
    applyRelief(f.map, true, 'aerial');
    expect(f.terrain()).toEqual({ source: DEM });
    expect(f.layers.some((l) => l.id === SHADE)).toBe(false);
    applyRelief(f.map, true, 'dark');
    expect(f.layers.some((l) => l.id === SHADE)).toBe(true);
    applyRelief(f.map, true, 'aerial');
    expect(f.layers.some((l) => l.id === SHADE)).toBe(false);
  });

  it('off: a flat map with nothing added, so nothing fetched; and flat again after relief', () => {
    const f = fakeMap();
    applyRelief(f.map, false, 'dark');
    expect(f.terrain()).toBeNull();
    expect(f.sources.size).toBe(0);
    expect(f.layers).toHaveLength(4);
    applyRelief(f.map, true, 'dark');
    applyRelief(f.map, false, 'dark');
    expect(f.terrain()).toBeNull();
    expect(f.layers.map((l) => l.id)).toEqual(['background', 'water', 'road', 'place']);
  });

  it('is idempotent', () => {
    const f = fakeMap();
    applyRelief(f.map, true, 'dark');
    applyRelief(f.map, true, 'dark');
    expect(f.layers.filter((l) => l.id === SHADE)).toHaveLength(1);
  });

  it('waits for the style; the last call before it loads wins', () => {
    const f = fakeMap(false);
    applyRelief(f.map, true, 'dark');
    applyRelief(f.map, false, 'dark');
    applyRelief(f.map, true, 'aerial');
    expect(f.terrain()).toBeNull();
    f.load();
    expect(f.terrain()).toEqual({ source: DEM });
    expect(f.layers.some((l) => l.id === SHADE)).toBe(false);
  });

  it('tells the ground when elevation arrives, and not for another source\'s data', () => {
    const f = fakeMap();
    applyRelief(f.map, true, 'dark');
    const e = groundEpoch();
    f.fire('data', { sourceId: 'openmaptiles' });
    expect(groundEpoch()).toBe(e);
    f.fire('data', { sourceId: DEM });
    expect(groundEpoch()).toBe(e + 1);
    f.fire('terrain');
    expect(groundEpoch()).toBe(e + 2);
  });
});

describe('shareCameraElevation', () => {
  it('gives deck.gl the height the camera looks at as map.transform.elevation: the ground\'s with relief, 0 without', () => {
    const f = fakeMap();
    shareCameraElevation(f.map);
    const t = () => (f.map as unknown as { transform: { elevation: number } }).transform.elevation;
    expect(t()).toBe(0);
    applyRelief(f.map, true, 'dark');
    expect(t()).toBe(412);
    applyRelief(f.map, false, 'dark');
    expect(t()).toBe(0);
  });
});
