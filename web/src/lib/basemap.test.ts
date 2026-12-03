import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyBasemap, keepOverAerial, keyWhite, loadBasemap, saveBasemap } from './basemap';

const fakeStorage = (init: Record<string, string> = {}) => {
  const m = new Map(Object.entries(init));
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) };
};

afterEach(() => vi.unstubAllGlobals());

describe('loadBasemap / saveBasemap', () => {
  it('round trips', () => {
    vi.stubGlobal('localStorage', fakeStorage());
    expect(loadBasemap()).toBe('dark');
    saveBasemap('aerial');
    expect(loadBasemap()).toBe('aerial');
    saveBasemap('dark');
    expect(loadBasemap()).toBe('dark');
  });

  it('is dark when storage holds junk', () => {
    vi.stubGlobal('localStorage', fakeStorage({ 'lemanlive.basemap': 'satellite' }));
    expect(loadBasemap()).toBe('dark');
  });

  it('is dark and does not throw when storage throws', () => {
    const boom = () => {
      throw new Error('SecurityError');
    };
    vi.stubGlobal('localStorage', { getItem: boom, setItem: boom });
    expect(loadBasemap()).toBe('dark');
    expect(() => saveBasemap('aerial')).not.toThrow();
  });
});

// one sample of each kind from the OpenFreeMap dark style (tiles.openfreemap.org/styles/dark)
describe('keepOverAerial', () => {
  it('keeps names, track and boundaries', () => {
    expect(keepOverAerial({ type: 'symbol', id: 'place_city', 'source-layer': 'place' })).toBe(true);
    expect(keepOverAerial({ type: 'symbol', id: 'water_name', 'source-layer': 'water_name' })).toBe(true);
    expect(keepOverAerial({ type: 'symbol', id: 'highway_name_other', 'source-layer': 'transportation_name' })).toBe(true);
    expect(keepOverAerial({ type: 'line', id: 'railway', 'source-layer': 'transportation' })).toBe(true);
    expect(keepOverAerial({ type: 'line', id: 'railway_transit_dashline', 'source-layer': 'transportation' })).toBe(true);
    expect(keepOverAerial({ type: 'line', id: 'boundary_country_z5-', 'source-layer': 'boundary' })).toBe(true);
    expect(keepOverAerial({ type: 'line', id: 'boundary_state', 'source-layer': 'boundary' })).toBe(true);
  });

  it('hides the ground and the other lines', () => {
    expect(keepOverAerial({ type: 'background', id: 'background' })).toBe(false);
    expect(keepOverAerial({ type: 'fill', id: 'water', 'source-layer': 'water' })).toBe(false);
    expect(keepOverAerial({ type: 'fill', id: 'building', 'source-layer': 'building' })).toBe(false);
    expect(keepOverAerial({ type: 'fill-extrusion', id: 'building-3d', 'source-layer': 'building' })).toBe(false);
    expect(keepOverAerial({ type: 'hillshade', id: 'hillshade' })).toBe(false);
    expect(keepOverAerial({ type: 'line', id: 'highway_motorway_inner', 'source-layer': 'transportation' })).toBe(false);
    expect(keepOverAerial({ type: 'line', id: 'highway_minor', 'source-layer': 'transportation' })).toBe(false);
    expect(keepOverAerial({ type: 'line', id: 'waterway', 'source-layer': 'waterway' })).toBe(false);
  });
});

describe('keyWhite', () => {
  const tile = (w: number, h: number, white: (x: number, y: number) => boolean) => {
    const px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const c = white(x, y) ? 255 : 90;
        px[i] = px[i + 1] = px[i + 2] = c;
        px[i + 3] = 255;
      }
    return px;
  };
  const alphas = (px: Uint8ClampedArray) => Array.from({ length: px.length / 4 }, (_, i) => px[i * 4 + 3]);

  it('keys out a tile whose left third is white', () => {
    const w = 30;
    const px = tile(w, 30, (x) => x < 10);
    expect(keyWhite(px, w, 30)).toBe(true);
    const a = alphas(px);
    for (let y = 0; y < 30; y++)
      for (let x = 0; x < w; x++) expect(a[y * w + x]).toBe(x < 10 ? 0 : 255);
    expect(px[(5 * w + 20) * 4]).toBe(90); // colour untouched
  });

  it('leaves a white square in the middle (snow, a roof) alone', () => {
    const px = tile(40, 40, (x, y) => x >= 10 && x < 30 && y >= 10 && y < 30);
    const before = px.slice();
    expect(keyWhite(px, 40, 40)).toBe(false);
    expect(px).toEqual(before);
  });

  it('leaves a 7-pixel white run on the edge alone, keys an 8-pixel one', () => {
    const run = (n: number) => tile(40, 40, (x, y) => y === 0 && x < n);
    const seven = run(7);
    const before = seven.slice();
    expect(keyWhite(seven, 40, 40)).toBe(false);
    expect(seven).toEqual(before);
    expect(keyWhite(run(8), 40, 40)).toBe(true);
  });

  it('counts a run that crosses a corner', () => {
    // 5 white pixels each side of the top-left corner (9 in a row)
    expect(keyWhite(tile(40, 40, (x, y) => (y === 0 && x < 5) || (x === 0 && y < 5)), 40, 40)).toBe(true);
  });

  it('treats a fully white tile as no data and a nearly white pixel (249) as photograph', () => {
    expect(keyWhite(tile(16, 16, () => true), 16, 16)).toBe(true);
    const px = tile(16, 16, () => true);
    for (let i = 0; i < px.length; i += 4) px[i] = 249;
    expect(keyWhite(px, 16, 16)).toBe(false);
  });
});

// A map with just what applyBasemap reads and writes.
function fakeMap(initial: { id: string; type: string; 'source-layer'?: string; paint?: Record<string, unknown> }[], loaded = true) {
  const layers = initial.map((l) => ({ ...l, layout: {} as Record<string, unknown>, paint: { ...(l.paint ?? {}) } }));
  const sources = new Set<string>();
  const handlers: (() => void)[] = [];
  const added: string[] = [];
  const map = {
    getStyle: () => ({ layers: loaded ? layers : [] }),
    getSource: (id: string) => (sources.has(id) ? {} : undefined),
    addSource: (id: string) => sources.add(id),
    getLayer: (id: string) => layers.find((l) => l.id === id),
    addLayer: (l: { id: string; type: string }, before?: string) => {
      added.push(l.id);
      const at = before ? layers.findIndex((x) => x.id === before) : layers.length;
      layers.splice(at, 0, { ...l, layout: {}, paint: {} });
    },
    getLayoutProperty: (id: string, p: string) => layers.find((l) => l.id === id)!.layout[p],
    setLayoutProperty: (id: string, p: string, v: unknown) => (layers.find((l) => l.id === id)!.layout[p] = v),
    getPaintProperty: (id: string, p: string) => layers.find((l) => l.id === id)!.paint[p],
    setPaintProperty: (id: string, p: string, v: unknown) => (layers.find((l) => l.id === id)!.paint[p] = v),
    once: (_: string, fn: () => void) => handlers.push(fn),
  };
  return {
    map: map as never,
    layers,
    added,
    handlers,
    load: () => {
      loaded = true;
      handlers.splice(0).forEach((h) => h());
    },
    vis: (id: string) => layers.find((l) => l.id === id)!.layout.visibility,
    paint: (id: string, p: string) => layers.find((l) => l.id === id)!.paint[p],
  };
}

describe('applyBasemap', () => {
  const style = () => [
    { id: 'background', type: 'background' },
    { id: 'water', type: 'fill', 'source-layer': 'water' },
    { id: 'highway_minor', type: 'line', 'source-layer': 'transportation' },
    { id: 'railway', type: 'line', 'source-layer': 'transportation', paint: { 'line-color': 'rgb(35,35,35)' } },
    { id: 'railway_dashline', type: 'line', 'source-layer': 'transportation', paint: { 'line-color': 'rgb(12,12,12)' } },
    { id: 'place_city', type: 'symbol', 'source-layer': 'place', paint: { 'text-color': 'rgb(101,101,101)', 'text-halo-width': 1 } },
  ];

  it('adds the imagery just above the background, swisstopo below IGN, once', () => {
    const f = fakeMap(style());
    applyBasemap(f.map, 'aerial');
    applyBasemap(f.map, 'aerial');
    expect(f.layers.map((l) => l.id).slice(0, 4)).toEqual(['background', 'aerial-swisstopo', 'aerial-ign', 'water']);
    expect(f.added).toEqual(['aerial-swisstopo', 'aerial-ign']);
    expect(f.vis('water')).toBe('none');
    expect(f.vis('highway_minor')).toBe('none');
    expect(f.vis('background')).toBe('none');
    expect(f.vis('railway')).toBe('visible');
    expect(f.vis('place_city')).toBe('visible');
    expect(f.paint('place_city', 'text-color')).not.toBe('rgb(101,101,101)');
    expect(f.paint('railway', 'line-color')).not.toBe('rgb(35,35,35)');
    expect(f.paint('railway_dashline', 'line-color')).toBe('rgb(12,12,12)');
  });

  it('puts everything back for dark, even after repeated toggles', () => {
    const f = fakeMap(style());
    for (const b of ['aerial', 'aerial', 'dark', 'aerial', 'dark', 'dark'] as const) applyBasemap(f.map, b);
    expect(f.vis('aerial-swisstopo')).toBe('none');
    expect(f.vis('aerial-ign')).toBe('none');
    for (const id of ['background', 'water', 'highway_minor', 'railway', 'place_city']) expect(f.vis(id)).toBe('visible');
    expect(f.paint('place_city', 'text-color')).toBe('rgb(101,101,101)');
    expect(f.paint('place_city', 'text-halo-width')).toBe(1);
    expect(f.paint('railway', 'line-color')).toBe('rgb(35,35,35)');
    expect(f.added).toEqual(['aerial-swisstopo', 'aerial-ign']);
  });

  it('before the style has loaded waits once, and the last call wins', () => {
    const f = fakeMap(style(), false);
    applyBasemap(f.map, 'aerial');
    applyBasemap(f.map, 'dark');
    applyBasemap(f.map, 'aerial');
    expect(f.handlers.length).toBe(1);
    expect(f.added).toEqual([]);
    f.load();
    expect(f.vis('aerial-ign')).toBe('visible');
    expect(f.vis('water')).toBe('none');
  });
});
