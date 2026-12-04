import type * as maplibregl from 'maplibre-gl';
import { SHADE } from './terrain';
import { tokenColor } from './token';

export type Basemap = 'dark' | 'aerial';

const KEY = 'lemanlive.basemap';

/** The remembered basemap; `dark` when nothing usable is stored or storage is unavailable (private window). */
export function loadBasemap(): Basemap {
  try {
    return localStorage.getItem(KEY) === 'aerial' ? 'aerial' : 'dark';
  } catch {
    return 'dark';
  }
}

export function saveBasemap(b: Basemap): void {
  try {
    localStorage.setItem(KEY, b);
  } catch {
    // the choice then lasts for the session only
  }
}

type StyleLayer = { type: string; id: string; 'source-layer'?: string; filter?: unknown };

/**
 * Which of the vector style's layers stay on top of the imagery: every symbol layer (place, road and water names),
 * the rail and transit track lines (OpenFreeMap names them `railway*`; their `*_dashline` overlays are not kept, a thin
 * line is enough on a photograph) and the boundary lines. Backgrounds, fills, 3D buildings, hillshade and the other
 * lines (roads, water outlines) are hidden: the photograph already shows them.
 */
export function keepOverAerial(layer: StyleLayer): boolean {
  if (layer.type === 'symbol') return true;
  if (layer.type !== 'line') return false;
  if (/dashline$/.test(layer.id)) return false;
  return layer['source-layer'] === 'boundary' || /^railway/.test(layer.id);
}

const BLOCK = 8; // JPEG's block size: IGN's "no data" is flat white in whole blocks
const NO_DATA = 254;
const RINGING_MIN = 244; // a block beside a no-data block: every pixel above this and the mean above RINGING_MEAN
const RINGING_MEAN = 250;
const EDGE_WHITE = 240; // near-white, in the block the edge runs through
const REACH = 2; // blocks
const GROW = 2; // px: the ringing along the edge of a flat block is a little under white

/**
 * IGN answers white where it has no photograph, in whole 8×8 JPEG blocks reaching the tile's edge. A block is "no data"
 * when all its pixels have r, g, b >= 254. A block beside one of those that has the ringing of the data next to it (all
 * >= 244, mean >= 250) goes with it, but the region does not spread through it. Only the no-data blocks connected to the
 * tile's perimeter (through no-data blocks no more than 2 blocks apart) are keyed: snow or a white roof, even a flat white block, inside the picture is photograph. The keyed
 * region takes in the near-white pixels (>= 240) of the blocks beside it (the data edge runs through a block), and is then
 * grown by 2 px to take the ringing along its edge. A tile with no no-data block on its perimeter is left
 * alone and this returns false; otherwise the keyed pixels get alpha 0 and it returns true.
 */
export function keyWhite(px: Uint8ClampedArray, w: number, h: number): boolean {
  const bw = Math.ceil(w / BLOCK);
  const bh = Math.ceil(h / BLOCK);
  const state = new Uint8Array(bw * bh); // 0 unknown, 1 no data, 2 photograph, 3 white with ringing
  const classify = (bx: number, by: number) => {
    const k = by * bw + bx;
    if (state[k]) return state[k];
    let min = 255;
    let sum = 0;
    let n = 0;
    const y1 = Math.min(h, (by + 1) * BLOCK);
    const x1 = Math.min(w, (bx + 1) * BLOCK);
    for (let y = by * BLOCK; y < y1; y++)
      for (let x = bx * BLOCK; x < x1; x++) {
        const i = (y * w + x) * 4;
        min = Math.min(min, px[i], px[i + 1], px[i + 2]);
        sum += px[i] + px[i + 1] + px[i + 2];
        n += 3;
      }
    // flat white (no data), or white with the ringing of the data next door; the second counts only beside a no-data block
    state[k] = min >= NO_DATA ? 1 : min >= RINGING_MIN && sum / n >= RINGING_MEAN ? 3 : 2;
    return state[k];
  };
  const keyed = new Uint8Array(bw * bh);
  const stack: number[] = [];
  const seed = (bx: number, by: number, beside = false) => {
    const k = by * bw + bx;
    if (keyed[k]) return;
    const c = classify(bx, by);
    if (c === 1) {
      keyed[k] = 1;
      stack.push(k);
    } else if (c === 3 && beside) keyed[k] = 1; // keyed, but the region does not spread through it
  };
  for (let bx = 0; bx < bw; bx++) {
    seed(bx, 0);
    seed(bx, bh - 1);
  }
  for (let by = 0; by < bh; by++) {
    seed(0, by);
    seed(bw - 1, by);
  }
  if (!stack.length) return false;
  while (stack.length) {
    const k = stack.pop()!;
    const bx = k % bw;
    const by = (k - bx) / bw;
    // the next no-data block within REACH blocks: the ringing along the data edge leaves pockets of white behind a mixed block
    for (let dy = -REACH; dy <= REACH; dy++)
      for (let dx = -REACH; dx <= REACH; dx++) if (bx + dx >= 0 && by + dy >= 0 && bx + dx < bw && by + dy < bh) seed(bx + dx, by + dy, Math.abs(dx) <= 1 && Math.abs(dy) <= 1);
  }
  // the keyed blocks as pixels, then grown by GROW px each way (a square): rows, then columns
  const mask = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const bx = Math.floor(x / BLOCK);
      const by = Math.floor(y / BLOCK);
      let on = keyed[by * bw + bx] === 1;
      if (!on) {
        // The block the data edge runs through is half white: its near-white pixels (>= 240) next to a keyed block are no data too.
        const i = (y * w + x) * 4;
        if (px[i] >= EDGE_WHITE && px[i + 1] >= EDGE_WHITE && px[i + 2] >= EDGE_WHITE) {
          for (let dy = -1; !on && dy <= 1; dy++)
            for (let dx = -1; !on && dx <= 1; dx++) {
              const nx = bx + dx;
              const ny = by + dy;
              on = nx >= 0 && ny >= 0 && nx < bw && ny < bh && keyed[ny * bw + nx] === 1;
            }
        }
      }
      mask[y * w + x] = on ? 1 : 0;
    }
  }
  const wide = new Uint8Array(w * h);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++)
      for (let d = Math.max(0, x - GROW); d <= Math.min(w - 1, x + GROW); d++)
        if (mask[y * w + d]) {
          wide[y * w + x] = 1;
          break;
        }
  for (let x = 0; x < w; x++)
    for (let y = 0; y < h; y++)
      for (let d = Math.max(0, y - GROW); d <= Math.min(h - 1, y + GROW); d++)
        if (wide[d * w + x]) {
          px[(y * w + x) * 4 + 3] = 0;
          break;
        }
  return true;
}

// Metropolitan France and Corsica with a margin of 30 km or more, as lon/lat polygons, hand-drawn and generous: IGN only
// answers over France, and a tile that misses these is not asked for. Where Germany and Switzerland lie close to the border
// (Freiburg, Zürich) the margin is thinner on purpose.
const FRANCE: [number, number][] = [
  [-5.4, 48.9], [-2.0, 49.9], [0.5, 50.3], [2.0, 51.3], [3.6, 51.2], [5.2, 50.6], [6.4, 49.9], [7.0, 49.6], [8.2, 49.2],
  [7.95, 48.6], [7.75, 48.1], [7.7, 47.55], [7.6, 47.0], [7.5, 46.3], [7.6, 45.6], [7.6, 44.3], [7.9, 43.5], [7.0, 42.9],
  [5.0, 42.7], [3.5, 42.1], [1.0, 42.1], [-1.0, 42.6], [-2.4, 43.2], [-2.6, 44.0], [-2.4, 46.0], [-3.2, 47.3], [-5.4, 47.8],
];
const CORSICA: [number, number][] = [[8.1, 41.0], [10.0, 41.0], [10.0, 43.4], [8.1, 43.4]];

/** The tile (z, x, y) that holds a point. */
export function tileOf(lon: number, lat: number, z: number): { z: number; x: number; y: number } {
  const n = 2 ** z;
  const r = (lat * Math.PI) / 180;
  return { z, x: Math.floor(((lon + 180) / 360) * n), y: Math.floor(((1 - Math.asinh(Math.tan(r)) / Math.PI) / 2) * n) };
}

const segCross = (a: [number, number], b: [number, number], c: [number, number], d: [number, number]) => {
  const o = (p: [number, number], q: [number, number], r: [number, number]) => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return o(a, b, c) !== o(a, b, d) && o(c, d, a) !== o(c, d, b);
};
const inside = (poly: [number, number][], x: number, y: number) => {
  let in_ = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i];
    const [xj, yj] = poly[j];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) in_ = !in_;
  }
  return in_;
};

/** Whether IGN may have a photograph in tile (z, x, y): its box meets metropolitan France or Corsica with a margin. */
export function ignMayCover(z: number, x: number, y: number): boolean {
  const n = 2 ** z;
  const lon = (tx: number) => (tx / n) * 360 - 180;
  const lat = (ty: number) => (Math.atan(Math.sinh(Math.PI * (1 - (2 * ty) / n))) * 180) / Math.PI;
  const [w, e, north, south] = [lon(x), lon(x + 1), lat(y), lat(y + 1)];
  const box: [number, number][] = [[w, south], [e, south], [e, north], [w, north]];
  return [FRANCE, CORSICA].some((poly) => {
    if (box.some(([bx, by]) => inside(poly, bx, by)) || poly.some(([px, py]) => px >= w && px <= e && py >= south && py <= north)) return true;
    for (let i = 0; i < poly.length; i++) for (let j = 0; j < 4; j++) if (segCross(poly[i], poly[(i + 1) % poly.length], box[j], box[(j + 1) % 4])) return true;
    return false;
  });
}

const SWISS = 'aerial-swisstopo';
const IGN = 'aerial-ign';

/** swisstopo answers 200 everywhere in Europe (coarse outside Switzerland); IGN answers white or 404 outside France. */
export const SWISSTOPO_URL = 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg';
export const IGN_URL =
  'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}';
/** The protocol that fetches IGN tiles and keys out the white (see `ign` in map.ts). */
export const IGN_TILES = 'ign://{z}/{x}/{y}';

/** An RGB token as a style colour. */
const cssToken = (name: string, fallback: [number, number, number]) => `rgb(${tokenColor(name, fallback).join(', ')})`;

/** What a kept layer is painted with over the photograph: light names with a dark halo, thin quiet track and borders. */
function aerialPaint(l: { type: string; id: string }): [string, unknown][] {
  const ink = cssToken('--color-ink', [240, 243, 247]);
  const bg = cssToken('--color-map-bg', [20, 23, 28]);
  if (l.type === 'symbol') {
    return [['text-color', ink], ['text-halo-color', bg], ['text-halo-width', 1.5], ['text-halo-blur', 0.5]];
  }
  if (/^railway/.test(l.id)) {
    return [['line-color', ink], ['line-width', ['interpolate', ['linear'], ['zoom'], 8, 0.5, 14, 1.5]], ['line-opacity', 0.65]];
  }
  return [['line-color', ink], ['line-width', 1], ['line-opacity', 0.6], ['line-blur', 0]]; // boundaries
}

type MapState = {
  want: Basemap;
  waiting: boolean; // a style.load handler is pending
  visibility: Map<string, unknown>; // style layer id -> its visibility before aerial hid it
  paint: Map<string, unknown>; // `${layer}\0${property}` -> its value before aerial changed it
};
const states = new WeakMap<maplibregl.Map, MapState>();

function stateOf(map: maplibregl.Map): MapState {
  let s = states.get(map);
  if (!s) states.set(map, (s = { want: 'dark', waiting: false, visibility: new Map(), paint: new Map() }));
  return s;
}

/** The style layers, or null while the style is not loaded yet. */
function layersOf(map: maplibregl.Map): maplibregl.LayerSpecification[] | null {
  try {
    const l = map.getStyle()?.layers;
    return l && l.length ? l : null;
  } catch {
    return null;
  }
}

// the imagery layers, and the relief shading (lib/terrain.ts shows and hides that one itself)
const own = (id: string) => id === SWISS || id === IGN || id === SHADE;

function setPaint(map: maplibregl.Map, s: MapState, id: string, prop: string, value: unknown) {
  const k = `${id}\0${prop}`;
  if (!s.paint.has(k)) s.paint.set(k, map.getPaintProperty(id, prop as never)); // the first value only: applying twice must not save our own
  map.setPaintProperty(id, prop as never, value as never);
}

function addAerial(map: maplibregl.Map, layers: maplibregl.LayerSpecification[]) {
  if (!map.getSource(SWISS)) {
    map.addSource(SWISS, { type: 'raster', tiles: [SWISSTOPO_URL], tileSize: 256, maxzoom: 20, attribution: '© swisstopo' });
  }
  if (!map.getSource(IGN)) {
    map.addSource(IGN, {
      type: 'raster',
      tiles: [IGN_TILES],
      tileSize: 256,
      minzoom: 6,
      maxzoom: 19,
      bounds: [-5.3, 41.2, 9.7, 51.2],
      attribution: '© IGN',
    });
  }
  // directly above the background, below everything else
  const bg = layers.findIndex((l) => l.type === 'background');
  const before = layers.slice(bg + 1).find((l) => !own(l.id))?.id;
  if (!map.getLayer(SWISS)) map.addLayer({ id: SWISS, type: 'raster', source: SWISS }, before);
  if (!map.getLayer(IGN)) map.addLayer({ id: IGN, type: 'raster', source: IGN }, before); // before the same layer: above swisstopo
}

/**
 * Shows the aerial imagery under the vector style's labels and rail lines, or the dark map again. Idempotent; before the
 * style has loaded it waits for it (the last call wins). The style is never replaced, so the deck.gl overlay is untouched.
 */
export function applyBasemap(map: maplibregl.Map, b: Basemap): void {
  const s = stateOf(map);
  s.want = b;
  const layers = layersOf(map);
  if (!layers) {
    if (!s.waiting) {
      s.waiting = true;
      map.once('style.load', () => {
        s.waiting = false;
        applyBasemap(map, s.want);
      });
    }
    return;
  }
  if (b === 'aerial') {
    addAerial(map, layers);
    for (const id of [SWISS, IGN]) map.setLayoutProperty(id, 'visibility', 'visible');
    for (const l of layers) {
      if (own(l.id)) continue;
      if (!s.visibility.has(l.id)) s.visibility.set(l.id, map.getLayoutProperty(l.id, 'visibility'));
      if (s.visibility.get(l.id) === 'none') continue; // hidden by the style itself: stays so, unpainted
      const keep = keepOverAerial(l as StyleLayer);
      map.setLayoutProperty(l.id, 'visibility', keep ? 'visible' : 'none');
      if (keep) for (const [p, v] of aerialPaint(l)) setPaint(map, s, l.id, p, v);
    }
    return;
  }
  for (const id of [SWISS, IGN]) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
  for (const [id, v] of s.visibility) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', (v as 'visible') ?? 'visible');
  for (const [k, v] of s.paint) {
    const [id, prop] = k.split('\0');
    if (map.getLayer(id)) map.setPaintProperty(id, prop as never, v as never);
  }
  s.visibility.clear();
  s.paint.clear();
}

/** A 1×1 transparent bitmap: what a tile with nothing in it becomes. */
export function emptyTile(): Promise<ImageBitmap> {
  return createImageBitmap(new ImageData(1, 1));
}

const aborted = (signal: AbortSignal) => signal.reason ?? new DOMException('aborted', 'AbortError');

/** Fetches one IGN tile for the `ign://` protocol. A tile outside France, a 404, a tiny white answer, a network or decode
 *  error is a transparent tile (no console error, swisstopo shows); an abort is an abort. Photographs have their white
 *  "no data" keyed out (see `keyWhite`). Every bitmap not returned is closed. */
export async function loadIgnTile(url: string, signal: AbortSignal): Promise<ImageBitmap> {
  const [z, x, y] = url.replace(/^ign:\/\//, '').split('/').map(Number);
  if (!ignMayCover(z, x, y)) return emptyTile();
  let blob: Blob;
  try {
    const res = await fetch(IGN_URL.replace('{z}', String(z)).replace('{x}', String(x)).replace('{y}', String(y)), { signal });
    if (!res.ok) return emptyTile();
    blob = await res.blob();
  } catch (e) {
    if (signal.aborted) throw e;
    return emptyTile();
  }
  if (blob.size < 2048) return emptyTile(); // the ~1.6 KB white "no data" JPEG
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(blob);
  } catch (e) {
    if (signal.aborted) throw e;
    return emptyTile();
  }
  if (signal.aborted) {
    bmp.close();
    throw aborted(signal);
  }
  let out = bmp;
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const canvas = new OffscreenCanvas(bmp.width, bmp.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.drawImage(bmp, 0, 0);
        const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
        if (keyWhite(img.data, img.width, img.height)) {
          ctx.putImageData(img, 0, 0);
          out = await createImageBitmap(canvas);
          bmp.close();
        }
      }
    } catch (e) {
      bmp.close();
      if (out !== bmp) out.close();
      if (signal.aborted) throw e;
      return emptyTile();
    }
  }
  if (signal.aborted) {
    out.close();
    throw aborted(signal);
  }
  return out;
}
