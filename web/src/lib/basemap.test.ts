import { afterEach, describe, expect, it, vi } from 'vitest';
import { applyBasemap, ignMayCover, keepOverAerial, keyWhite, loadBasemap, loadIgnTile, saveBasemap, tileOf } from './basemap';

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
    expect(keepOverAerial({ type: 'line', id: 'railway_transit_dashline', 'source-layer': 'transportation' })).toBe(false); // the dashes are dropped
    expect(keepOverAerial({ type: 'line', id: 'waterway', 'source-layer': 'waterway' })).toBe(false);
  });
});

describe('keyWhite', () => {
  /** A tile of `shade(x, y)` greys (alpha 255). */
  const tile = (w: number, h: number, shade: (x: number, y: number) => number) => {
    const px = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++)
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        px[i] = px[i + 1] = px[i + 2] = shade(x, y);
        px[i + 3] = 255;
      }
    return px;
  };
  const white = (f: (x: number, y: number) => boolean) => (x: number, y: number) => (f(x, y) ? 255 : 90);
  const alpha = (px: Uint8ClampedArray, w: number, x: number, y: number) => px[(y * w + x) * 4 + 3];

  it('keys a white left third and grows it by 2 px, leaving the rest and the colours alone', () => {
    const w = 48;
    const px = tile(w, 48, white((x) => x < 16));
    expect(keyWhite(px, w, 48)).toBe(true);
    for (let y = 0; y < 48; y++)
      for (let x = 0; x < w; x++) expect(alpha(px, w, x, y)).toBe(x < 18 ? 0 : 255);
    expect(px[(5 * w + 30) * 4]).toBe(90);
    expect(px[(5 * w + 10) * 4]).toBe(255); // only alpha changes
  });

  it('keys a fringe just under white next to the data edge (the grown 2 px)', () => {
    const w = 48;
    // white block columns 0-1, then 2 px of ringing at 246 (inside the next block), then photograph
    const px = tile(w, 48, (x) => (x < 16 ? 255 : x < 18 ? 246 : 90));
    keyWhite(px, w, 48);
    expect(alpha(px, w, 19, 20)).toBe(0); // the ringing (246) and 2 px beyond it
    expect(alpha(px, w, 20, 20)).toBe(255);
  });

  it('keys the white half of the block the data edge runs through', () => {
    const w = 48;
    // blocks 0-1 white; block 2 (x 16..23) is white for x < 20 only
    const px = tile(w, 48, (x) => (x < 20 ? 255 : 90));
    keyWhite(px, w, 48);
    expect(alpha(px, w, 19, 20)).toBe(0);
    expect(alpha(px, w, 21, 20)).toBe(0); // the 2 px growth
    expect(alpha(px, w, 22, 20)).toBe(255);
  });

  it('leaves a white square in the middle alone', () => {
    const px = tile(48, 48, white((x, y) => x >= 8 && x < 40 && y >= 8 && y < 40));
    const before = px.slice();
    expect(keyWhite(px, 48, 48)).toBe(false);
    expect(px).toEqual(before);
  });

  it('leaves noisy snow (240 to 255) touching the edge alone', () => {
    let seed = 7;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const px = tile(64, 64, () => 240 + Math.floor(rnd() * 16));
    const before = px.slice();
    expect(keyWhite(px, 64, 64)).toBe(false);
    expect(px).toEqual(before);
  });

  it('leaves an isolated flat white block inside alone, but keys one on the edge', () => {
    const inner = tile(48, 48, white((x, y) => x >= 16 && x < 24 && y >= 16 && y < 24));
    const before = inner.slice();
    expect(keyWhite(inner, 48, 48)).toBe(false);
    expect(inner).toEqual(before);
    expect(keyWhite(tile(48, 48, white((x, y) => x < 8 && y < 8)), 48, 48)).toBe(true);
  });

  it('keys only the no-data blocks connected to the edge: a white block inside next to one on the edge goes too, a detached one stays', () => {
    const px = tile(64, 64, white((x, y) => (x < 8 && y < 32) || (x >= 8 && x < 16 && y >= 8 && y < 16) || (x >= 40 && x < 48 && y >= 40 && y < 48)));
    expect(keyWhite(px, 64, 64)).toBe(true);
    expect(alpha(px, 64, 12, 12)).toBe(0); // joined to the edge strip
    expect(alpha(px, 64, 44, 44)).toBe(255); // detached
  });

  it('treats a whole white tile as no data, and one at 253 or 248 as photograph (ringing alone is not no data)', () => {
    expect(keyWhite(tile(16, 16, () => 255), 16, 16)).toBe(true);
    expect(keyWhite(tile(16, 16, () => 253), 16, 16)).toBe(false);
    expect(keyWhite(tile(16, 16, () => 248), 16, 16)).toBe(false);
  });

  it('takes the block of ringing beside a no-data block, but does not spread through it', () => {
    // flat white block column 0, then ringing (253) in columns 1 to 3: column 1 goes (beside the no-data one) and so do
    // the near-white pixels of column 2, but column 3 stays
    const px = tile(40, 32, (x) => (x < 8 ? 255 : x < 32 ? 253 : 90));
    expect(keyWhite(px, 40, 32)).toBe(true);
    expect(alpha(px, 40, 12, 16)).toBe(0);
    expect(alpha(px, 40, 30, 16)).toBe(255);
  });
});

describe('ignMayCover', () => {
  const at = (lon: number, lat: number, z = 13) => {
    const t = tileOf(lon, lat, z);
    return ignMayCover(t.z, t.x, t.y);
  };
  it('covers France and its border towns', () => {
    for (const [name, lon, lat] of [
      ['Geneva', 6.1432, 46.2102], ['Annemasse', 6.2358, 46.1938], ['Lyon', 4.835, 45.764], ['Brest', -4.486, 48.39],
      ['Strasbourg', 7.752, 48.573], ['Nice', 7.262, 43.703], ['Ajaccio', 8.738, 41.919], ['Bayonne', -1.474, 43.493],
      ['Chamonix', 6.869, 45.924], ['Lille', 3.063, 50.629],
    ] as const) expect(at(lon, lat), name).toBe(true);
  });
  it('leaves out its neighbours', () => {
    for (const [name, lon, lat] of [
      ['Milan', 9.19, 45.464], ['Freiburg', 7.8494, 47.996], ['Zürich', 8.541, 47.377], ['London', -0.1276, 51.507],
      ['Barcelona', 2.173, 41.385], ['Munich', 11.58, 48.14], ['Madrid', -3.7, 40.42],
    ] as const) expect(at(lon, lat), name).toBe(false);
  });
  it('is true for a coarse tile covering France, and false for one over the Atlantic', () => {
    expect(ignMayCover(6, 32, 22)).toBe(true);
    expect(ignMayCover(6, 25, 28)).toBe(false);
  });
});

// A map with just what applyBasemap reads and writes.
function fakeMap(initial: { id: string; type: string; 'source-layer'?: string; paint?: Record<string, unknown>; layout?: Record<string, unknown> }[], loaded = true) {
  const layers = initial.map((l) => ({ ...l, layout: { ...(l.layout ?? {}) } as Record<string, unknown>, paint: { ...(l.paint ?? {}) } }));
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
  const expr = ['interpolate', ['linear'], ['zoom'], 5, 'rgb(1,2,3)', 10, 'rgb(4,5,6)'];
  const style = () => [
    { id: 'background', type: 'background' },
    { id: 'water', type: 'fill', 'source-layer': 'water' },
    { id: 'highway_minor', type: 'line', 'source-layer': 'transportation' },
    { id: 'railway', type: 'line', 'source-layer': 'transportation', paint: { 'line-color': 'rgb(35,35,35)', 'line-width': ['literal', 3] } },
    { id: 'railway_dashline', type: 'line', 'source-layer': 'transportation', paint: { 'line-color': 'rgb(12,12,12)' } },
    { id: 'boundary_state', type: 'line', 'source-layer': 'boundary', paint: { 'line-blur': 2 } },
    { id: 'place_city', type: 'symbol', 'source-layer': 'place', paint: { 'text-color': expr, 'text-halo-width': 1 } }, // no halo blur set
    { id: 'place_hidden', type: 'symbol', 'source-layer': 'place', layout: { visibility: 'none' }, paint: { 'text-color': 'rgb(9,9,9)' } },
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
    expect(f.vis('railway_dashline')).toBe('none'); // the dashes are dropped
    expect(f.vis('place_city')).toBe('visible');
    expect(f.paint('place_city', 'text-color')).not.toEqual(expr);
  });

  it('draws rail and borders thin and quiet, and names with a halo', () => {
    const f = fakeMap(style());
    applyBasemap(f.map, 'aerial');
    expect(f.paint('railway', 'line-opacity')).toBe(0.65);
    expect(JSON.stringify(f.paint('railway', 'line-width'))).toContain('1.5');
    expect(f.paint('boundary_state', 'line-width')).toBe(1);
    expect(f.paint('boundary_state', 'line-opacity')).toBe(0.6);
    expect(f.paint('boundary_state', 'line-blur')).toBe(0);
    expect(f.paint('place_city', 'text-halo-width')).toBe(1.5);
    expect(String(f.paint('place_city', 'text-color'))).toMatch(/^rgb\(/); // from the tokens, not a literal
  });

  it('puts everything back for dark, even after repeated toggles: expressions equal, unset properties unset', () => {
    const f = fakeMap(style());
    for (const b of ['aerial', 'aerial', 'dark', 'aerial', 'dark', 'dark'] as const) applyBasemap(f.map, b);
    expect(f.vis('aerial-swisstopo')).toBe('none');
    expect(f.vis('aerial-ign')).toBe('none');
    for (const id of ['background', 'water', 'highway_minor', 'railway', 'railway_dashline', 'place_city']) expect(f.vis(id)).toBe('visible');
    expect(f.paint('place_city', 'text-color')).toEqual(expr);
    expect(f.paint('place_city', 'text-halo-width')).toBe(1);
    expect(f.paint('place_city', 'text-halo-blur')).toBeUndefined();
    expect(f.paint('place_city', 'text-halo-color')).toBeUndefined();
    expect(f.paint('railway', 'line-color')).toBe('rgb(35,35,35)');
    expect(f.paint('railway', 'line-width')).toEqual(['literal', 3]);
    expect(f.paint('railway', 'line-opacity')).toBeUndefined();
    expect(f.paint('boundary_state', 'line-blur')).toBe(2);
    expect(f.added).toEqual(['aerial-swisstopo', 'aerial-ign']);
  });

  it('keeps a layer the style hides hidden, unpainted, in aerial and after the round trip', () => {
    const f = fakeMap(style());
    applyBasemap(f.map, 'aerial');
    expect(f.vis('place_hidden')).toBe('none');
    expect(f.paint('place_hidden', 'text-color')).toBe('rgb(9,9,9)');
    applyBasemap(f.map, 'aerial');
    applyBasemap(f.map, 'dark');
    expect(f.vis('place_hidden')).toBe('none');
    expect(f.paint('place_hidden', 'text-color')).toBe('rgb(9,9,9)');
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

describe('loadIgnTile', () => {
  const geneva = tileOf(6.14, 46.2, 13);
  const url = `ign://${geneva.z}/${geneva.x}/${geneva.y}`;
  const milan = tileOf(9.19, 45.46, 13);
  const bitmap = (width = 256) => ({ width, height: width, close: vi.fn() });
  const fromArg = (src: unknown) => bitmap(src instanceof ImageData ? src.width : 256); // the empty tile is made from a 1x1 ImageData
  const blobOf = (n: number) => new Blob([new Uint8Array(n)]);
  const setup = (over: { fetch?: unknown; cib?: unknown; canvas?: unknown } = {}) => {
    const made: { close: ReturnType<typeof vi.fn> }[] = [];
    const cib = vi.fn(async (src: unknown) => {
      const b = fromArg(src);
      made.push(b);
      return b;
    });
    const fetchMock = vi.fn((over.fetch ?? (async () => ({ ok: true, blob: async () => blobOf(5000) }))) as () => Promise<unknown>);
    vi.stubGlobal('fetch', fetchMock);
    vi.stubGlobal('createImageBitmap', (over.cib ?? cib) as never);
    vi.stubGlobal('ImageData', class { constructor(public width: number, public height: number) {} });
    if (over.canvas !== undefined) vi.stubGlobal('OffscreenCanvas', over.canvas);
    return { fetchMock, cib, made };
  };
  // an OffscreenCanvas whose picture is all photograph (nothing to key) or whole white
  const canvasOf = (shade: number) =>
    class {
      constructor(public width: number, public height: number) {}
      getContext() {
        const w = this.width;
        const h = this.height;
        return {
          drawImage: () => {},
          putImageData: () => {},
          getImageData: () => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4).fill(shade) }),
        };
      }
    };
  const live = new AbortController().signal;

  it('returns a transparent tile for a 404 and for a body under 2 KB', async () => {
    const a = setup({ fetch: async () => ({ ok: false }) });
    const t = (await loadIgnTile(url, live)) as unknown as { width: number };
    expect(t.width).toBe(1);
    expect(a.cib).toHaveBeenCalledTimes(1); // only the empty tile
    const b = setup({ fetch: async () => ({ ok: true, blob: async () => blobOf(1600) }) });
    expect(((await loadIgnTile(url, live)) as unknown as { width: number }).width).toBe(1);
    expect(b.cib).toHaveBeenCalledTimes(1);
  });

  it('returns a transparent tile for a network error, and rethrows an abort', async () => {
    setup({ fetch: async () => { throw new TypeError('offline'); } });
    expect(((await loadIgnTile(url, live)) as unknown as { width: number }).width).toBe(1);
    const ac = new AbortController();
    ac.abort();
    setup({ fetch: async () => { throw new DOMException('aborted', 'AbortError'); } });
    await expect(loadIgnTile(url, ac.signal)).rejects.toThrow();
  });

  it('does not fetch at all outside France', async () => {
    const { fetchMock } = setup();
    const t = (await loadIgnTile(`ign://${milan.z}/${milan.x}/${milan.y}`, live)) as unknown as { width: number };
    expect(t.width).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a transparent tile when decoding fails, and an abort during decoding closes the bitmap', async () => {
    setup({ cib: vi.fn().mockRejectedValueOnce(new Error('bad jpeg')).mockImplementation(async (src: unknown) => fromArg(src)) });
    expect(((await loadIgnTile(url, live)) as unknown as { width: number }).width).toBe(1);
    const ac = new AbortController();
    const b = bitmap();
    setup({ cib: vi.fn(async () => (ac.abort(), b)) });
    await expect(loadIgnTile(url, ac.signal)).rejects.toThrow();
    expect(b.close).toHaveBeenCalled();
  });

  it('returns the decoded bitmap unkeyed without OffscreenCanvas', async () => {
    vi.stubGlobal('OffscreenCanvas', undefined);
    const { made } = setup();
    const t = await loadIgnTile(url, live);
    expect(t).toBe(made[0]);
    expect(made[0].close).not.toHaveBeenCalled();
  });

  it('returns the original bitmap when nothing is keyed, and a new one (closing the old) when white is', async () => {
    const a = setup({ canvas: canvasOf(90) });
    expect(await loadIgnTile(url, live)).toBe(a.made[0]);
    expect(a.made[0].close).not.toHaveBeenCalled();
    const b = setup({ canvas: canvasOf(255) });
    const out = await loadIgnTile(url, live);
    expect(b.made).toHaveLength(2);
    expect(out).toBe(b.made[1]);
    expect(b.made[0].close).toHaveBeenCalled();
    expect(b.made[1].close).not.toHaveBeenCalled();
  });

  it('closes the bitmap and returns a transparent tile when keying throws', async () => {
    const boom = class { getContext() { throw new Error('no 2d'); } };
    const a = setup({ canvas: boom });
    const t = (await loadIgnTile(url, live)) as unknown as { width: number };
    expect(t.width).toBe(1);
    expect(a.made[0].close).toHaveBeenCalled();
  });
});
