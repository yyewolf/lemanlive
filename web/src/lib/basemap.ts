import type * as maplibregl from 'maplibre-gl';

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
 * the rail and transit track lines (OpenFreeMap names them `railway*`) and the boundary lines. Backgrounds, fills,
 * 3D buildings, hillshade and the other lines (roads, water outlines) are hidden: the photograph already shows them.
 */
export function keepOverAerial(layer: StyleLayer): boolean {
  if (layer.type === 'symbol') return true;
  if (layer.type !== 'line') return false;
  return layer['source-layer'] === 'boundary' || /^railway/.test(layer.id);
}

const WHITE = 250;
const MIN_RUN = 8;
const isWhite = (px: Uint8ClampedArray, i: number) => px[i] >= WHITE && px[i + 1] >= WHITE && px[i + 2] >= WHITE;

/**
 * IGN answers white where it has no photograph. Such a tile is white up to its edge; a snowfield or a white roof is not
 * (it ends inside the tile, or touches the edge for a few pixels at most). So a tile is "no data" only if a run of at
 * least 8 consecutive pixels along its perimeter is white; then every white pixel gets alpha 0 (the picture below, swisstopo,
 * shows through) and this returns true. Otherwise `px` is left alone and this returns false.
 */
export function keyWhite(px: Uint8ClampedArray, w: number, h: number): boolean {
  if (w < 1 || h < 1) return false;
  // the perimeter as one ring: top row left to right, right column down, bottom row right to left, left column up
  const n = w === 1 || h === 1 ? w * h : 2 * (w + h) - 4;
  const at = (k: number) => {
    let x: number;
    let y: number;
    if (w === 1 || h === 1) {
      x = k % w;
      y = Math.floor(k / w);
    } else if (k < w) {
      x = k;
      y = 0;
    } else if (k < w + h - 1) {
      x = w - 1;
      y = k - w + 1;
    } else if (k < 2 * w + h - 2) {
      x = w - 1 - (k - (w + h - 2));
      y = h - 1;
    } else {
      x = 0;
      y = h - 1 - (k - (2 * w + h - 3));
    }
    return (y * w + x) * 4;
  };
  let run = 0;
  let edge = false;
  for (let k = 0; k < 2 * n && !edge; k++) {
    // twice round, so a run that crosses the start of the ring is counted whole
    run = isWhite(px, at(k % n)) ? run + 1 : 0;
    edge = run >= MIN_RUN;
  }
  if (!edge) return false;
  for (let i = 0; i < w * h * 4; i += 4) if (isWhite(px, i)) px[i + 3] = 0;
  return true;
}

const SWISS = 'aerial-swisstopo';
const IGN = 'aerial-ign';

/** swisstopo answers 200 everywhere in Europe (coarse outside Switzerland); IGN answers white or 404 outside France. */
export const SWISSTOPO_URL = 'https://wmts.geo.admin.ch/1.0.0/ch.swisstopo.swissimage/default/current/3857/{z}/{x}/{y}.jpeg';
export const IGN_URL =
  'https://data.geopf.fr/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=ORTHOIMAGERY.ORTHOPHOTOS&STYLE=normal&FORMAT=image/jpeg&TILEMATRIXSET=PM&TILEMATRIX={z}&TILEROW={y}&TILECOL={x}';
/** The protocol that fetches IGN tiles and keys out the white (see `ign` in map.ts). */
export const IGN_TILES = 'ign://{z}/{x}/{y}';

const LIGHT = '#eef1f6'; // text and track over the photograph
const DARK = '#14171c'; // the halo behind them (the map background token, near enough, for a style property)
const TEXT_PAINT: [string, unknown][] = [
  ['text-color', LIGHT],
  ['text-halo-color', DARK],
  ['text-halo-width', 1.5],
  ['text-halo-blur', 0.5],
];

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

const own = (id: string) => id === SWISS || id === IGN;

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
      const keep = keepOverAerial(l as StyleLayer);
      map.setLayoutProperty(l.id, 'visibility', keep ? 'visible' : 'none');
      if (!keep) continue;
      if (l.type === 'symbol') for (const [p, v] of TEXT_PAINT) setPaint(map, s, l.id, p, v);
      else if (l.type === 'line' && !/dashline$/.test(l.id)) setPaint(map, s, l.id, 'line-color', LIGHT); // the dark dashes on it stay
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

/** A 1×1 transparent PNG: what a tile with nothing in it becomes. */
export function emptyTile(): Promise<ImageBitmap> {
  return createImageBitmap(new ImageData(1, 1));
}

/** Fetches one IGN tile for the `ign://` protocol: nothing (404, tiny white answer, network error) is a transparent tile,
 *  so MapLibre reports no error and swisstopo shows; photographs have their white "no data" keyed out. */
export async function loadIgnTile(url: string, signal: AbortSignal): Promise<ImageBitmap> {
  const [z, x, y] = url.replace(/^ign:\/\//, '').split('/');
  let blob: Blob;
  try {
    const res = await fetch(IGN_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y), { signal });
    if (!res.ok) return emptyTile();
    blob = await res.blob();
  } catch (e) {
    if (signal.aborted) throw e;
    return emptyTile();
  }
  if (blob.size < 2048) return emptyTile(); // the ~1.6 KB white "no data" JPEG
  const bmp = await createImageBitmap(blob);
  const canvas = new OffscreenCanvas(bmp.width, bmp.height);
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return bmp;
  ctx.drawImage(bmp, 0, 0);
  const img = ctx.getImageData(0, 0, bmp.width, bmp.height);
  if (!keyWhite(img.data, img.width, img.height)) return bmp;
  bmp.close();
  ctx.putImageData(img, 0, 0);
  return createImageBitmap(canvas);
}
