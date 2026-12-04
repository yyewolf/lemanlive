import type * as maplibregl from 'maplibre-gl';
import type { Basemap } from './basemap';
import { groundChanged } from './ground';

export type Relief = 'relief' | 'flat';

const KEY = 'lemanlive.relief';

/** The remembered choice; relief unless `flat` is stored (storage may be unavailable: a private window). */
export function loadRelief(): Relief {
  try {
    return localStorage.getItem(KEY) === 'flat' ? 'flat' : 'relief';
  } catch {
    return 'relief';
  }
}

export function saveRelief(r: Relief): void {
  try {
    localStorage.setItem(KEY, r);
  } catch {
    // the choice then lasts for the session only
  }
}

/** Mapterhorn's elevation tiles: keyless, terrarium-encoded, the whole world (swisstopo and IGN surveys over the lake's region). */
export const DEM_TILES = 'https://tiles.mapterhorn.com/{z}/{x}/{y}.webp';
export const DEM = 'relief-dem';
const SHADE_DEM = 'relief-shade-dem'; // MapLibre wants a source of its own for the shading: sharing one with the terrain shows seams
/** The shading layer's id (the basemap leaves it alone: it is ours, see `applyBasemap`). */
export const SHADE = 'relief-shade';

const source = (): maplibregl.RasterDEMSourceSpecification => ({
  type: 'raster-dem',
  tiles: [DEM_TILES],
  encoding: 'terrarium',
  tileSize: 512,
  maxzoom: 14,
  attribution: '<a href="https://mapterhorn.com/attribution" target="_blank">© Mapterhorn</a>',
});

/**
 * deck.gl's overlay asks the map where its camera looks; for a map with terrain it reads the height of that point from
 * `map.transform.elevation`, which MapLibre 6 no longer has (the transform is private). Without it the overlay is drawn
 * for a camera looking at sea level and nothing sits on the ground. This gives it that one number back.
 */
export function shareCameraElevation(map: maplibregl.Map): void {
  const t = { elevation: 0 };
  Object.defineProperty(map, 'transform', {
    configurable: true,
    get: () => {
      t.elevation = map.getTerrain() ? map.getCameraTargetElevation() : 0;
      return t;
    },
  });
}

type MapState = { relief: boolean; basemap: Basemap; waiting: boolean; listening: boolean };
const states = new WeakMap<maplibregl.Map, MapState>();

function styleReady(map: maplibregl.Map): boolean {
  try {
    return !!map.getStyle()?.layers?.length;
  } catch {
    return false;
  }
}

/**
 * Makes the map a surface (or flat again): the ground takes its height from the elevation tiles, and on the dark map
 * the slopes are shaded so that they read from above too (a photograph has its own shadows). Idempotent; before the
 * style has loaded it waits for it (the last call wins). Nothing is fetched while relief is off.
 */
export function applyRelief(map: maplibregl.Map, relief: boolean, basemap: Basemap): void {
  let s = states.get(map);
  if (!s) states.set(map, (s = { relief, basemap, waiting: false, listening: false }));
  s.relief = relief;
  s.basemap = basemap;
  const st = s;
  if (!styleReady(map)) {
    if (!st.waiting) {
      st.waiting = true;
      map.once('style.load', () => {
        st.waiting = false;
        applyRelief(map, st.relief, st.basemap);
      });
    }
    return;
  }
  if (!st.listening) {
    st.listening = true;
    // the ground rises as its tiles arrive, sharper ones after coarse ones: what the overlay drew is redrawn then
    map.on('terrain', groundChanged);
    map.on('data', (e) => {
      if ((e as { sourceId?: string }).sourceId === DEM) groundChanged();
    });
  }
  if (relief) {
    if (!map.getSource(DEM)) map.addSource(DEM, source());
    if (!map.getTerrain()) map.setTerrain({ source: DEM });
  } else if (map.getTerrain()) {
    map.setTerrain(null);
  }
  const shade = relief && basemap === 'dark';
  if (shade && !map.getLayer(SHADE)) {
    if (!map.getSource(SHADE_DEM)) map.addSource(SHADE_DEM, source());
    // over the land and water fills, under the roads, the tracks and the names
    const before = map.getStyle().layers.find((l) => l.type === 'line' || l.type === 'symbol')?.id;
    map.addLayer(
      {
        id: SHADE,
        type: 'hillshade',
        source: SHADE_DEM,
        // quiet on the dark map: slopes facing away darken a little, lit ones lift to a cool grey
        paint: { 'hillshade-exaggeration': 0.5, 'hillshade-shadow-color': '#000000', 'hillshade-highlight-color': '#5a6470', 'hillshade-accent-color': '#000000' },
      },
      before,
    );
  } else if (!shade && map.getLayer(SHADE)) {
    map.removeLayer(SHADE);
  }
  groundChanged();
}
